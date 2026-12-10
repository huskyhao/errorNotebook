package services

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"erro-notebook/backend/internal/integrations/ai"
	"erro-notebook/backend/internal/models"
	"erro-notebook/backend/internal/repository"
	"erro-notebook/backend/internal/storage"
	"gorm.io/gorm"
)

func practiceFixture(t *testing.T) (*QuestionService, *PracticeService, *gorm.DB) {
	t.Helper()
	q, db := integrationService(t)
	return q, NewPracticeService(repository.NewPracticeSessionRepository(db), q.questionRepo, q.learningRepo), db
}

func choiceFixture(t *testing.T, db *gorm.DB) models.Question {
	t.Helper()
	q := models.Question{Stem: "哪个元素属于集合 {2,4}？", QuestionType: "single_choice", SourceType: "image",
		OCRStatus: "completed", AnalysisStatus: "completed", Options: []models.QuestionOption{
			{OptionKey: "A", Content: "4", SortOrder: 1}, {OptionKey: "B", Content: "3", SortOrder: 2}}}
	if err := db.Create(&q).Error; err != nil {
		t.Fatal(err)
	}
	return q
}

func answerSession(t *testing.T, p *PracticeService, answer string, ids ...int64) int64 {
	t.Helper()
	session, err := p.CreateSession(CreateSessionInput{QuestionIDs: ids})
	if err != nil {
		t.Fatal(err)
	}
	for i := range ids {
		if err := p.AnswerQuestion(session.ID, i, answer); err != nil {
			t.Fatal(err)
		}
	}
	return session.ID
}

func TestResumeSessionList(t *testing.T) {
	_, practice, db := practiceFixture(t)
	a, b, c := choiceFixture(t, db), choiceFixture(t, db), choiceFixture(t, db)
	first, err := practice.CreateSession(CreateSessionInput{QuestionIDs: []int64{a.ID, b.ID, c.ID}})
	if err != nil {
		t.Fatal(err)
	}
	if err := practice.AnswerQuestion(first.ID, 0, "B"); err != nil {
		t.Fatal(err)
	}
	if err := practice.AnswerQuestion(first.ID, 1, "A"); err != nil {
		t.Fatal(err)
	}
	if err := practice.SkipQuestion(first.ID, 1); err != nil {
		t.Fatal(err)
	}
	second, err := practice.CreateSession(CreateSessionInput{QuestionIDs: []int64{b.ID}})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.PracticeSession{}).Where("id = ?", second.ID).Update("created_at", first.CreatedAt).Error; err != nil {
		t.Fatal(err)
	}
	active, err := practice.ListSessions("in_progress")
	if err != nil || len(active) != 2 || active[0].ID != second.ID || active[0].AnsweredCount != 0 ||
		active[1].ID != first.ID || active[1].AnsweredCount != 1 || active[1].TotalCount != 3 || active[1].GradedCount != 0 {
		t.Fatalf("in-progress sessions: %+v, %v", active, err)
	}
	// An older client could persist an answer containing only line breaks.
	if err := practice.AnswerQuestion(first.ID, 2, "\t\r\n"); err != nil {
		t.Fatal(err)
	}
	active, err = practice.ListSessions("in_progress")
	if err != nil || len(active) != 2 || active[1].AnsweredCount != 1 {
		t.Fatalf("blank answer counted as done: %+v, %v", active, err)
	}
	restored, err := practice.GetSession(first.ID)
	if err != nil || restored.Questions[2].Status != "unanswered" || restored.Questions[2].UserAnswer != nil {
		t.Fatalf("blank answer on resume: %+v, %v", restored, err)
	}
	done, err := practice.ListSessions("submitted")
	if err != nil || done == nil || len(done) != 0 {
		t.Fatalf("expected an empty submitted list: %+v, %v", done, err)
	}
	var learningCount int64
	if err := db.Model(&models.QuestionLearningState{}).Count(&learningCount).Error; err != nil || learningCount != 0 {
		t.Fatalf("unfinished practice changed learning state: %d, %v", learningCount, err)
	}
	if _, err := practice.SubmitSession(first.ID); err != nil {
		t.Fatal(err)
	}
	active, err = practice.ListSessions("in_progress")
	if err != nil || len(active) != 1 || active[0].ID != second.ID {
		t.Fatalf("unexpected resumable session after submit: %+v, %v", active, err)
	}
	done, err = practice.ListSessions("submitted")
	if err != nil || len(done) != 1 || done[0].ID != first.ID || done[0].AnsweredCount != 1 {
		t.Fatalf("unexpected submitted session: %+v, %v", done, err)
	}
	all, err := practice.ListSessions("")
	if err != nil || len(all) != 2 {
		t.Fatalf("unfiltered sessions: %+v, %v", all, err)
	}
}

func TestResumeAndResultsAfterDeletingPracticeQuestions(t *testing.T) {
	qs, p, db := practiceFixture(t)
	ctx := context.Background()
	a, b := choiceFixture(t, db), choiceFixture(t, db)
	for _, id := range []int64{a.ID, b.ID} {
		if _, err := qs.UpdateQuestion(ctx, id, UpdateQuestionInput{CorrectAnswer: ptrString("B")}); err != nil {
			t.Fatal(err)
		}
	}
	empty := answerSession(t, p, "B", a.ID)
	partial := answerSession(t, p, "B", a.ID, b.ID)
	finished := answerSession(t, p, "B", a.ID, b.ID)
	legacy := answerSession(t, p, "B", a.ID, b.ID)
	for _, id := range []int64{finished, legacy} {
		if _, err := p.SubmitSession(id); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Model(&models.PracticeSession{}).Where("id = ?", legacy).Update("graded_count", nil).Error; err != nil {
		t.Fatal(err)
	}
	if err := qs.DeleteQuestion(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	active, err := p.ListSessions("in_progress")
	if err != nil || len(active) != 1 || active[0].ID != partial || active[0].TotalCount != 1 || active[0].AnsweredCount != 1 {
		t.Fatalf("resumable sessions after deletion: %+v, %v", active, err)
	}
	detail, err := p.GetSession(empty)
	if err != nil || detail.TotalCount != 0 || detail.Questions == nil || len(detail.Questions) != 0 {
		t.Fatalf("empty session: %+v, %v", detail, err)
	}
	if _, err := p.SubmitSession(empty); err == nil {
		t.Fatal("empty session was graded")
	}
	detail, err = p.GetSession(partial)
	if err != nil || detail.TotalCount != 1 || len(detail.Questions) != 1 || detail.Questions[0].OrderIndex != 1 {
		t.Fatalf("remaining question lost its orderIndex: %+v, %v", detail, err)
	}
	result, err := p.SubmitSession(partial)
	if err != nil || result.TotalCount != 1 || result.GradedCount != 1 || result.CorrectCount != 1 {
		t.Fatalf("submitted remaining question: %+v, %v", result, err)
	}

	checkHistory := func(remaining int) {
		t.Helper()
		sessions, err := p.ListSessions("submitted")
		if err != nil || len(sessions) != 3 {
			t.Fatalf("submitted sessions: %+v, %v", sessions, err)
		}
		for _, session := range sessions {
			total, grade := 2, 2
			switch session.ID {
			case legacy:
				grade = remaining
			case partial:
				total, grade = 1, 1
			}
			if session.TotalCount != total || session.CorrectCount != grade || session.GradedCount != grade {
				t.Fatalf("unexpected historical summary: %+v", session)
			}
			detail, err := p.GetSession(session.ID)
			if err != nil || detail.CorrectCount != grade {
				t.Fatalf("historical detail: %+v, %v", detail, err)
			}
			result, err := p.GetSessionResults(session.ID)
			if err != nil || result.TotalCount != total || result.CorrectCount != grade || result.GradedCount != grade ||
				result.Questions == nil || len(result.Questions) != remaining {
				t.Fatalf("historical result: %+v, %v", result, err)
			}
		}
	}
	checkHistory(1)
	if err := qs.DeleteQuestion(ctx, b.ID); err != nil {
		t.Fatal(err)
	}
	checkHistory(0)
}

func TestPracticeGradingEvidence(t *testing.T) {
	qs, p, db := practiceFixture(t)
	for _, tc := range []struct {
		name, fingerprint, manual, status       string
		graded, correct, wrong, mastery, streak int
	}{
		{"no answer", "", "", "needs_review", 0, 0, 0, 2, 1},
		{"stale AI", "outdated", "", "needs_review", 0, 0, 0, 2, 1},
		{"confirmed B before reanalysis", "outdated", "B", "correct", 1, 1, 0, 3, 2},
		{"current AI A", "current", "", "wrong", 1, 0, 1, 1, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := choiceFixture(t, db)
			if tc.fingerprint != "" {
				q.CorrectAnswer = ptrString("A")
				if err := db.Model(&q).Update("correct_answer", "A").Error; err != nil {
					t.Fatal(err)
				}
				fp := tc.fingerprint
				if fp == "current" {
					fp = questionSurfaceFingerprint(&q)
				}
				if err := db.Create(&models.Analysis{QuestionID: q.ID, Provider: "fixture", Answer: ptrString("A"),
					ContentJSON: `{"answer":"A"}`, SourceSurfaceFingerprint: fp, TaxonomyCandidateSnapshotJSON: "{}", GeneratedAt: time.Now()}).Error; err != nil {
					t.Fatal(err)
				}
			}
			if tc.manual != "" {
				if _, err := qs.UpdateQuestion(context.Background(), q.ID, UpdateQuestionInput{CorrectAnswer: &tc.manual}); err != nil {
					t.Fatal(err)
				}
			}
			due := time.Now().Add(-time.Hour).Truncate(time.Second)
			if err := db.Create(&models.QuestionLearningState{QuestionID: q.ID, MasteryLevel: 2, CorrectStreak: 1,
				NextReviewAt: &due, WeaknessTags: "[]", ReviewAdvice: "[]"}).Error; err != nil {
				t.Fatal(err)
			}
			id := answerSession(t, p, "B", q.ID)
			for range 2 {
				result, err := p.SubmitSession(id)
				if err != nil {
					t.Fatal(err)
				}
				item := result.Questions[0]
				if result.TotalCount != 1 || result.CorrectCount != tc.correct || result.GradedCount != tc.graded ||
					result.ScorePercent != float64(tc.correct*100) || item.Status != tc.status || derefString(item.UserAnswer) != "B" {
					t.Fatalf("unexpected result %+v, item %+v", result, item)
				}
				if tc.graded == 0 && (item.IsCorrect != nil || item.Score != nil || item.MaxScore != nil || item.CorrectAnswer != nil) {
					t.Fatalf("pending answer graded: %+v", item)
				}
			}
			state, err := qs.learningRepo.GetByQuestionID(q.ID)
			if err != nil || state.MasteryLevel != tc.mastery || state.WrongCount != tc.wrong || state.CorrectStreak != tc.streak ||
				(tc.graded == 0 && !state.NextReviewAt.Equal(due)) {
				t.Fatalf("state %+v, err %v", state, err)
			}
			sessions, err := p.ListSessions("")
			if err != nil {
				t.Fatal(err)
			}
			for _, session := range sessions {
				if session.ID == id && (session.GradedCount != tc.graded || session.CorrectCount != tc.correct) {
					t.Fatalf("statistics disagree: %+v", session)
				}
			}
		})
	}
}

func TestSubmitRollbackAndConcurrentRetry(t *testing.T) {
	qs, p, db := practiceFixture(t)
	a, b := choiceFixture(t, db), choiceFixture(t, db)
	for _, q := range []models.Question{a, b} {
		if _, err := qs.UpdateQuestion(context.Background(), q.ID, UpdateQuestionInput{CorrectAnswer: ptrString("A")}); err != nil {
			t.Fatal(err)
		}
	}
	id := answerSession(t, p, "B", a.ID, b.ID)
	// Force a late database failure after the first learning-state update.
	if err := db.Exec(fmt.Sprintf("CREATE TRIGGER reject_grade BEFORE UPDATE ON practice_session_questions FOR EACH ROW BEGIN IF NEW.question_id = %d THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'test rollback'; END IF; END", b.ID)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := p.SubmitSession(id); err == nil {
		t.Fatal("expected transaction failure")
	}
	if err := db.Exec("DROP TRIGGER reject_grade").Error; err != nil {
		t.Fatal(err)
	}
	first, err := p.GetSession(id)
	if err != nil || first.Status != "in_progress" || first.Questions[0].Status != "answered" {
		t.Fatalf("partial session: %+v %v", first, err)
	}
	if state, err := qs.learningRepo.GetByQuestionID(a.ID); err != nil || state != nil {
		t.Fatalf("partial state: %+v %v", state, err)
	}
	results := make(chan error, 2)
	for range 2 {
		go func() { _, err := p.SubmitSession(id); results <- err }()
	}
	for range 2 {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	for _, q := range []models.Question{a, b} {
		state, err := qs.learningRepo.GetByQuestionID(q.ID)
		if err != nil || state.WrongCount != 1 {
			t.Fatalf("duplicated state: %+v %v", state, err)
		}
	}
	if err := p.AnswerQuestion(id, 0, "A"); err == nil {
		t.Fatal("submitted attempt changed")
	}
}

func TestReviewSelectedAttemptAndRedo(t *testing.T) {
	qs, p, db := practiceFixture(t)
	q := choiceFixture(t, db)
	ctx := context.Background()
	if _, err := qs.UpdateQuestion(ctx, q.ID, UpdateQuestionInput{CorrectAnswer: ptrString("A")}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.QuestionLearningState{QuestionID: q.ID, MistakeReason: ptrString("遗漏集合条件"), WeaknessTags: "[]", ReviewAdvice: "[]"}).Error; err != nil {
		t.Fatal(err)
	}
	first, err := p.SubmitSession(answerSession(t, p, "A", q.ID))
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.QuestionLearningState{}).Where("question_id = ?", q.ID).Update("next_review_at", time.Now().Add(-time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	groups, err := p.GetPracticeRecommendations(time.Now())
	if err != nil {
		t.Fatal(err)
	}
	redo, err := p.CreateSession(CreateSessionInput{Name: groups[0].Title, QuestionIDs: groups[0].QuestionIDs})
	if err != nil {
		t.Fatal(err)
	}
	if redo.Questions[0].UserAnswer != nil {
		t.Fatal("prior answer shown on redo")
	}
	if _, err := qs.RunAgentAction(ctx, q.ID, "study_review", nil, &redo.Questions[0].ID); !errors.Is(err, ErrAttemptNotFound) {
		t.Fatal("open session accepted", err)
	}
	if err := p.AnswerQuestion(redo.ID, 0, "B"); err != nil {
		t.Fatal(err)
	}
	second, err := p.SubmitSession(redo.ID)
	if err != nil {
		t.Fatal(err)
	}
	item := second.Questions[0]
	if derefString(item.PreviousAnswer) != "A" || derefString(item.UserAnswer) != "B" || item.MistakeReason != "遗漏集合条件" {
		t.Fatalf("redo evidence %+v", item)
	}
	var calls int
	wantAnswer := "A"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req ai.AgentActionRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
		}
		if req.Context.LatestAnswer != wantAnswer || req.Context.ReferenceAnswer != "A" {
			t.Errorf("unexpected review evidence: %+v", req.Context)
		}
		calls++
		json.NewEncoder(w).Encode(ai.AgentActionResponse{QuestionID: q.ID, Action: "study_review", Status: "completed", Result: json.RawMessage(`{"reviewFocus":"检查集合元素"}`)})
	}))
	defer server.Close()
	qs.aiClient = ai.NewClient(server.URL, 5*time.Second)
	for _, result := range []*PracticeSessionResult{first, second} {
		attempt := result.Questions[0]
		wantAnswer = *attempt.UserAnswer
		resp, err := qs.RunAgentAction(ctx, q.ID, "study_review", nil, &attempt.ID)
		if err != nil || resp.Status != "completed" {
			t.Fatal(resp, err)
		}
	}
	other := choiceFixture(t, db)
	if _, err := qs.RunAgentAction(ctx, other.ID, "study_review", nil, &item.ID); !errors.Is(err, ErrAttemptNotFound) {
		t.Fatal("other question's answer accepted", err)
	}
	if _, err := qs.SubmitAnswer(ctx, q.ID, SubmitAnswerInput{UserAnswer: "工作台作答"}); err != nil {
		t.Fatal(err)
	}
	wantAnswer = "工作台作答"
	if resp, err := qs.RunAgentAction(ctx, q.ID, "study_review", nil, nil); err != nil || resp.Status != "completed" {
		t.Fatal(resp, err)
	}
	if _, err := qs.UpdateQuestion(ctx, q.ID, UpdateQuestionInput{CorrectAnswer: ptrString("B")}); err != nil {
		t.Fatal(err)
	}
	resp, err := qs.RunAgentAction(ctx, q.ID, "study_review", nil, &item.ID)
	if err != nil || resp.Status != "needs_input" || resp.Warnings[0] != "attempt_basis_changed" || calls != 3 {
		t.Fatal(resp, err, calls)
	}
	history, err := p.GetSessionResults(second.ID)
	if err != nil || history.Questions[0].ReviewWarning != "attempt_basis_changed" || derefString(history.Questions[0].CorrectAnswer) != "A" {
		t.Fatal(history, err)
	}
}

func TestDueReviewCountAndLimit(t *testing.T) {
	_, p, db := practiceFixture(t)
	now := time.Now().Truncate(time.Second)
	future := now.Add(time.Hour)
	unready := choiceFixture(t, db)
	if err := db.Create(&models.QuestionLearningState{QuestionID: unready.ID, NextReviewAt: &future, WeaknessTags: "[]", ReviewAdvice: "[]"}).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i <= 12; i++ {
		if i > 0 {
			q := choiceFixture(t, db)
			if err := db.Create(&models.QuestionLearningState{QuestionID: q.ID, NextReviewAt: &now, WeaknessTags: "[]", ReviewAdvice: "[]"}).Error; err != nil {
				t.Fatal(err)
			}
		}
		if i != 0 && i != 3 && i != 12 {
			continue
		}
		groups, err := p.GetPracticeRecommendations(now)
		if err != nil {
			t.Fatal(err)
		}
		today := groups[0]
		if today.TotalCount == nil || *today.TotalCount != int64(i) || today.Count != min(i, 8) || len(today.QuestionIDs) != today.Count {
			t.Fatalf("%d due: %+v", i, today)
		}
	}
}

func TestPracticeSnapshotsAndLegacyResults(t *testing.T) {
	qs, p, db := practiceFixture(t)
	ctx := context.Background()
	q := choiceFixture(t, db)
	if _, err := qs.UpdateQuestion(ctx, q.ID, UpdateQuestionInput{CorrectAnswer: ptrString("B")}); err != nil {
		t.Fatal(err)
	}
	id := answerSession(t, p, "B", q.ID)
	if _, err := qs.UpdateQuestion(ctx, q.ID, UpdateQuestionInput{Stem: ptrString("更改后的集合题")}); err != nil {
		t.Fatal(err)
	}
	result, err := p.SubmitSession(id)
	if err != nil {
		t.Fatal(err)
	}
	item := result.Questions[0]
	if item.Question.Stem != q.Stem || item.Status != "needs_review" || item.ReviewWarning != "attempt_basis_changed" {
		t.Fatalf("grade used a different prompt: %+v", item)
	}
	// Legacy submitted records retain their original verdict. The current
	// answer cannot be represented as their historical reference.
	correct := true
	old := models.PracticeSession{Name: "旧练习", Status: "submitted", TotalCount: 2, CorrectCount: 1,
		Questions: []models.PracticeSessionQuestion{
			{QuestionID: q.ID, OrderIndex: 0, Status: "correct", IsCorrect: &correct, UserAnswer: ptrString("A")},
			{QuestionID: q.ID, OrderIndex: 1, Status: "manual_required", UserAnswer: ptrString("旧主观题作答")},
		}}
	if err := db.Create(&old).Error; err != nil {
		t.Fatal(err)
	}
	result, err = p.SubmitSession(old.ID)
	if err != nil {
		t.Fatal(err)
	}
	item = result.Questions[0]
	if result.GradedCount != 1 || result.CorrectCount != 1 || item.Status != "correct" || item.CorrectAnswer != nil || item.ReviewWarning != "missing_attempt_snapshot" {
		t.Fatalf("legacy result lost or fabricated: %+v", result)
	}
	sessions, err := p.ListSessions("")
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range sessions {
		if s.ID == old.ID && s.GradedCount != 1 {
			t.Fatalf("legacy denominator = %d", s.GradedCount)
		}
	}
	resp, err := qs.RunAgentAction(ctx, q.ID, "study_review", nil, &item.ID)
	if err != nil || resp.Status != "needs_input" || resp.Warnings[0] != "missing_attempt_snapshot" {
		t.Fatal(resp, err)
	}
}

func TestAnalysisCannotReplaceConfirmedAnswer(t *testing.T) {
	qs, p, db := practiceFixture(t)
	q := choiceFixture(t, db)
	ctx := context.Background()
	if _, err := qs.UpdateQuestion(ctx, q.ID, UpdateQuestionInput{CorrectAnswer: ptrString("B")}); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"status":"completed","analysis":{"answer":"A","summary":"另一个解答"}}`))
	}))
	defer server.Close()
	qs.aiClientAsync = ai.NewClient(server.URL, 5*time.Second)
	job := models.Job{QuestionID: q.ID, JobID: "test-contradicting-analysis", JobType: "analyze", Status: "processing"}
	if err := db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	if err := qs.processAnalysisJob(ctx, &job); err != nil {
		t.Fatal(err)
	}
	detail, err := qs.GetQuestion(ctx, q.ID)
	if err != nil || detail.ReferenceAnswer != "B" || detail.ReferenceAnswerSource != "manual" {
		t.Fatal(detail, err)
	}
	result, err := p.SubmitSession(answerSession(t, p, "B", q.ID))
	if err != nil || result.CorrectCount != 1 || derefString(result.Questions[0].CorrectAnswer) != "B" {
		t.Fatal(result, err)
	}
}

func TestPracticeOCRAvailability(t *testing.T) {
	options := []models.QuestionOption{{OptionKey: "A", Content: "甲"}, {OptionKey: "B", Content: "乙"}, {OptionKey: "D", Content: "丁"}}
	for _, tc := range []struct {
		stem, kind, ocr, warnings, want string
		options                         []models.QuestionOption
	}{
		{"", "single_choice", "processing", "[]", "recognizing", nil},
		{"", "single_choice", "failed", "[]", "failed", nil},
		{"题面提取不完整，请人工校准", "subjective", "needs_review", "[]", "calibrate", nil},
		{"就餐哲学家", "single_choice", "completed", "[]", "calibrate", options},
		{"就餐哲学家", "single_choice", "completed", `["missing_options_C"]`, "calibrate", options[:2]},
		{"return ((x > θ) ? x*f(x-1) : 2);", "single_choice", "completed", `["ocr_code_review_recommended"]`, "ready", options[:2]},
		{"最大文件大小", "single_choice", "completed", `["ocr_math_layout_review_recommended"]`, "ready", options[:2]},
		{"判断正误", "judge", "completed", "[]", "ready", nil},
	} {
		q := models.Question{Stem: tc.stem, QuestionType: tc.kind, Options: tc.options, SourceType: "image", OCRStatus: tc.ocr, AnalysisStatus: "processing", StructureWarnings: &tc.warnings}
		if got := practiceAvailability(&q); got != tc.want {
			t.Errorf("%s/%s: got %s, want %s", tc.stem, tc.ocr, got, tc.want)
		}
	}
}

func TestBatchImportKeepsValidFiles(t *testing.T) {
	qs, practice, db := practiceFixture(t)
	store, err := storage.NewLocalObjectStorage(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	qs.objectStorage = store
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for _, name := range []string{"rejected.pdf", "accepted.png"} {
		part, err := writer.CreateFormFile("files", name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = part.Write([]byte("storage fixture")); err != nil {
			t.Fatal(err)
		}
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	form, err := multipart.NewReader(&body, writer.Boundary()).ReadForm(4096)
	if err != nil {
		t.Fatal(err)
	}
	defer form.RemoveAll()
	result, err := qs.BatchImportQuestions(context.Background(), BatchImportInput{Files: form.File["files"]})
	if err != nil {
		t.Fatal(err)
	}
	if result.Total != 2 || len(result.Questions) != 2 {
		t.Fatal(result)
	}
	bad, good := result.Questions[0], result.Questions[1]
	if bad.FileName != "rejected.pdf" || bad.Status != "failed" || bad.Error == "" || bad.QuestionID != 0 || good.Status != "queued" || good.QuestionID == 0 {
		t.Fatal(result)
	}
	var job models.Job
	if err = db.Where("job_id = ? AND question_id = ?", good.JobID, good.QuestionID).First(&job).Error; err != nil {
		t.Fatal(err)
	}
	detail, err := qs.GetQuestion(context.Background(), good.QuestionID)
	if err != nil || detail.ImagePath == nil || detail.PracticeAvailability != "recognizing" {
		t.Fatal(detail, err)
	}
	t.Run("failed OCR can be retried and answered during analysis", func(t *testing.T) {
		ctx := context.Background()
		job.Attempts = job.MaxAttempts
		qs.failOrRetryJob(&job, errors.New("fixture image decode failure"))
		failed, err := qs.GetQuestion(ctx, good.QuestionID)
		if err != nil || failed.PracticeAvailability != "failed" {
			t.Fatal(failed, err)
		}
		retry, err := qs.RetryOCR(ctx, good.QuestionID)
		if err != nil || retry.JobID != good.JobID || retry.Status != "queued" {
			t.Fatal(retry, err)
		}
		again, err := qs.RetryOCR(ctx, good.QuestionID)
		if err != nil || *again != *retry {
			t.Fatal(again, err)
		}
		started, release := make(chan struct{}), make(chan struct{})
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/internal/v1/ocr/parse" {
				w.Write([]byte(`{"rawText":"题干 A.甲 B.乙","structuredQuestion":{"stem":"选取甲项","questionType":"single_choice","options":[{"key":"A","content":"甲"},{"key":"B","content":"乙"}]}}`))
				return
			}
			close(started)
			select {
			case <-release:
				w.Write([]byte(`{"status":"completed","analysis":{"answer":"A","summary":"甲为 A 项"}}`))
			case <-r.Context().Done():
			}
		}))
		defer server.Close()
		qs.aiClientAsync = ai.NewClient(server.URL, 5*time.Second)
		ocrJob, err := qs.jobRepo.GetByJobID(retry.JobID)
		if err != nil || ocrJob == nil {
			t.Fatal(ocrJob, err)
		}
		if err = qs.processOCRJob(ctx, ocrJob); err != nil {
			t.Fatal(err)
		}
		analysis, err := qs.jobRepo.GetLatestByQuestionIDAndType(good.QuestionID, "analyze")
		if err != nil || analysis == nil {
			t.Fatal(analysis, err)
		}
		done := make(chan error, 1)
		go func() { done <- qs.processAnalysisJob(ctx, analysis) }()
		select {
		case <-started:
		case err := <-done:
			t.Fatalf("analysis ended before the fixture replied: %v", err)
		case <-time.After(5 * time.Second):
			t.Fatal("analysis did not start")
		}
		detail, err := qs.GetQuestion(ctx, good.QuestionID)
		if err != nil || detail.PracticeAvailability != "ready" || detail.AnalysisStatus != "processing" {
			t.Fatal(detail, err)
		}
		sessionID := answerSession(t, practice, "A", good.QuestionID)
		close(release)
		if err = <-done; err != nil {
			t.Fatal(err)
		}
		graded, err := practice.SubmitSession(sessionID)
		if err != nil || graded.CorrectCount != 1 || graded.GradedCount != 1 {
			t.Fatal(graded, err)
		}
	})
}
