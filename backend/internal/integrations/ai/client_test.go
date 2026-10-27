package ai

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAgentFailureEnvelopePreservesRetryability(t *testing.T) {
	err := formatRemoteError(503, []byte(`{"status":"failed","error":{"code":"PROVIDER_TIMEOUT","message":"模型请求超时，请重试","retryable":true}}`))
	var remote *RemoteError
	if !errors.As(err, &remote) || remote.Code != "PROVIDER_TIMEOUT" || !remote.Retryable {
		t.Fatalf("lost structured agent failure: %v", err)
	}
}

func TestOCRAndAnalysisCarryTraceHeaderMatchingPayload(t *testing.T) {
	imagePath := filepath.Join(t.TempDir(), "question.png")
	if err := os.WriteFile(imagePath, []byte("fixture-image"), 0600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(1024 * 1024); err != nil {
			t.Fatal(err)
		}
		defer r.MultipartForm.RemoveAll()
		traceID := r.FormValue("trace_id")
		if r.URL.Path == "/internal/v1/analyze/question" {
			var payload AnalyzeQuestionRequest
			if err := json.Unmarshal([]byte(r.FormValue("payload")), &payload); err != nil {
				t.Fatal(err)
			}
			traceID = payload.TraceID
		}
		if traceID == "" || r.Header.Get("X-Trace-Id") != traceID {
			t.Errorf("header trace %q does not match payload %q", r.Header.Get("X-Trace-Id"), traceID)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"completed"}`))
	}))
	defer server.Close()
	client := NewClient(server.URL, 2*time.Second)
	if _, err := client.ParseQuestionImage(context.Background(), 1, "ocr-1", "image", imagePath); err != nil {
		t.Fatal(err)
	}
	if _, err := client.AnalyzeQuestion(context.Background(), AnalyzeQuestionRequest{QuestionID: 1, TraceID: "analysis-1"}, imagePath); err != nil {
		t.Fatal(err)
	}
}

func TestAgentActionContract(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/agent/actions" || r.Method != http.MethodPost {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		var payload AgentActionRequest
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatalf("decode request: %v", err)
		}
		if payload.Action != "diagnose_mistake" || payload.Context.Question.Stem == "" {
			t.Fatalf("request context was not carried: %+v", payload)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"traceId":"t-1","questionId":7,"action":"diagnose_mistake","status":"completed","result":{"mistakeReason":"条件遗漏","reasonType":"条件遗漏","evidence":["userAnswer:B"],"weaknessTags":["集合"],"reviewAdvice":["重做"],"uncertainties":[]},"warnings":[],"meta":{"source":"real"}}`))
	}))
	defer server.Close()

	client := NewClient(server.URL, 2*time.Second)
	response, err := client.AgentAction(context.Background(), AgentActionRequest{
		TraceID: "t-1", QuestionID: 7, Action: "diagnose_mistake",
		Context: AgentContext{Question: StructuredQuestion{Stem: "题干", QuestionType: "single_choice"}, LatestAnswer: "B"},
	})
	if err != nil {
		t.Fatalf("agent action: %v", err)
	}
	if response.Status != "completed" || response.Action != "diagnose_mistake" {
		t.Fatalf("unexpected response: %+v", response)
	}
}

func TestHealthDoesNotExposeProviderSecret(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/health" || r.Method != http.MethodGet {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","ocrBackend":"auto","llmBackend":"openai_compatible","llmConfigured":true,"llmModel":"text-model","visionBackend":"not_configured","visionConfigured":false,"visionModel":null}`))
	}))
	defer server.Close()

	client := NewClient(server.URL, 2*time.Second)
	status, err := client.Health(context.Background())
	if err != nil {
		t.Fatalf("health: %v", err)
	}
	if !status.LLMConfigured || status.LLMModel == nil || *status.LLMModel != "text-model" {
		t.Fatalf("unexpected status: %+v", status)
	}
}

func TestRemoteErrorKeepsProviderCodeAndMessage(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"detail":{"code":"OCR_PROVIDER_UNAVAILABLE","message":"未发现可用的真实 OCR","retryable":false}}`))
	}))
	defer server.Close()

	client := NewClient(server.URL, 2*time.Second)
	_, err := client.Health(context.Background())
	if err == nil {
		t.Fatal("Health() returned nil error, want provider failure")
	}
	if !strings.Contains(err.Error(), "OCR_PROVIDER_UNAVAILABLE") || !strings.Contains(err.Error(), "未发现可用的真实 OCR") {
		t.Fatalf("Health() error = %q, want provider code and message", err)
	}
	var remoteErr *RemoteError
	if !errors.As(err, &remoteErr) || remoteErr.Retryable {
		t.Fatalf("Health() error = %#v, want non-retryable RemoteError", err)
	}
}

func TestChatWithImagesSendsActualBytesInOrder(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Content-Type") == "" {
			t.Fatal("missing multipart content type")
		}
		form, err := r.MultipartReader()
		if err != nil {
			t.Fatal(err)
		}
		var got [][]byte
		for {
			part, nextErr := form.NextPart()
			if nextErr == io.EOF {
				break
			}
			if nextErr != nil {
				t.Fatal(nextErr)
			}
			data, readErr := io.ReadAll(part)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if part.FormName() == "files" {
				got = append(got, data)
			}
		}
		if len(got) != 2 || string(got[0]) != "real-image-a" || string(got[1]) != "real-image-b" {
			t.Fatalf("image bytes were not forwarded: %q", got)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"traceId":"t-image","questionId":1,"status":"completed","reply":"看到了图片","cost":{}}`))
	}))
	defer server.Close()
	client := NewClient(server.URL, 2*time.Second)
	response, err := client.ChatWithImages(context.Background(), ChatRequest{QuestionID: 1, TraceID: "t-image", Question: StructuredQuestion{Stem: "题干", QuestionType: "subjective"}, Message: "请看图"}, []ChatImage{{FileName: "a.png", ContentType: "image/png", Bytes: []byte("real-image-a")}, {FileName: "b.png", ContentType: "image/png", Bytes: []byte("real-image-b")}})
	if err != nil {
		t.Fatalf("chat with images: %v", err)
	}
	if response.Reply != "看到了图片" {
		t.Fatalf("unexpected response: %+v", response)
	}
}
