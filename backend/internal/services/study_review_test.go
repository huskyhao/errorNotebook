package services

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"erro-notebook/backend/internal/integrations/ai"
	"erro-notebook/backend/internal/models"
)

func TestStudyReviewUsesCurrentEvidenceAndRejectsChangedAttempt(t *testing.T) {
	s, db := integrationService(t)
	q := seedQuestion(t, db)
	if err := db.Model(&q).Updates(map[string]any{"user_answer": "B", "correct_answer": "A"}).Error; err != nil {
		t.Fatal(err)
	}
	q.CorrectAnswer = ptrString("A")
	analysis := models.Analysis{QuestionID: q.ID, Provider: "test", ContentJSON: `{"answer":"A","summary":"核对已知条件"}`,
		SourceSurfaceFingerprint: questionSurfaceFingerprint(&q), TaxonomyCandidateSnapshotJSON: `{}`, GeneratedAt: time.Now()}
	if err := db.Create(&analysis).Error; err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request ai.AgentActionRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if request.Action != "study_review" || request.QuestionID != q.ID || len(request.Context.Conversation) != 0 {
			t.Errorf("unexpected request: %+v", request)
		}
		result := ai.AgentActionResponse{Action: request.Action, QuestionID: q.ID, TraceID: request.TraceID, Status: "completed",
			Result: json.RawMessage(`{"reviewFocus":"核对已知条件"}`)}
		if request.Context.LatestAnswer == "B" {
			if request.Context.Analysis == nil || request.Context.ReferenceAnswer != "A" {
				t.Error("current evidence was omitted")
			}
			if err := db.Model(&models.Question{}).Where("id = ?", q.ID).Update("user_answer", "A").Error; err != nil {
				t.Error(err)
			}
		} else {
			if request.Context.Analysis != nil || request.Context.ReferenceAnswer != "" {
				t.Error("stale evidence was forwarded")
			}
			result.Status, result.Result, result.Warnings = "needs_input", nil, []string{"missing_review_basis"}
		}
		if err := json.NewEncoder(w).Encode(result); err != nil {
			t.Error(err)
		}
	}))
	t.Cleanup(server.Close)
	s.aiClient = ai.NewClient(server.URL, 5*time.Second)

	response, err := s.RunAgentAction(context.Background(), q.ID, "study_review", nil, nil)
	if err != nil || response.Status != "needs_input" || len(response.Result) != 0 || len(response.Warnings) != 1 || response.Warnings[0] != "review_context_changed" {
		t.Fatalf("outdated attempt returned a plan: %+v, %v", response, err)
	}
	if err := db.Model(&models.Question{}).Where("id = ?", q.ID).Update("analysis_stale", true).Error; err != nil {
		t.Fatal(err)
	}
	response, err = s.RunAgentAction(context.Background(), q.ID, "study_review", nil, nil)
	if err != nil || response.Status != "needs_input" || len(response.Warnings) != 1 || response.Warnings[0] != "missing_review_basis" {
		t.Fatalf("unexpected stale evidence response: %+v, %v", response, err)
	}
}
