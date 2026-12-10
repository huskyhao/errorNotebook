package services

import (
	"context"
	"erro-notebook/backend/internal/database"
	"erro-notebook/backend/internal/integrations/ai"
	"erro-notebook/backend/internal/models"
	"erro-notebook/backend/internal/repository"
	"errors"
	"fmt"
	driver "github.com/go-sql-driver/mysql"
	"gorm.io/driver/mysql"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

func integrationService(t *testing.T) (*QuestionService, *gorm.DB) {
	t.Helper()
	dsn := os.Getenv("TEST_MYSQL_DSN")
	if dsn == "" {
		t.Skip("set TEST_MYSQL_DSN to run isolated MySQL integration checks")
	}
	cfg, err := driver.ParseDSN(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.DBName = ""
	admin, err := gorm.Open(mysql.Open(cfg.FormatDSN()), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	name := fmt.Sprintf("erro_test_%d", time.Now().UnixNano())
	if err := admin.Exec("CREATE DATABASE `" + name + "` CHARACTER SET utf8mb4").Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = admin.Exec("DROP DATABASE `" + name + "`").Error; sql, _ := admin.DB(); _ = sql.Close() })
	cfg.DBName = name
	db, err := gorm.Open(mysql.Open(cfg.FormatDSN()), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sql, _ := db.DB(); _ = sql.Close() })
	if err := database.AutoMigrate(db); err != nil {
		t.Fatal(err)
	}
	s := NewQuestionService(repository.NewQuestionRepository(db), repository.NewJobRepository(db), repository.NewAnalysisRepository(db), repository.NewChatRepository(db), repository.NewBatchRepository(db), repository.NewLearningStateRepository(db), repository.NewCategoryRepository(db), repository.NewTagRepository(db), nil, nil, nil)
	return s, db
}

func seedQuestion(t *testing.T, db *gorm.DB) models.Question {
	t.Helper()
	q := models.Question{Stem: "原始题干", QuestionType: "single_choice", SourceType: "manual", OCRStatus: "completed", AnalysisStatus: "completed", RawOCRText: ptrString("原始证据"), StructureWarnings: ptrString(`["missing_options_C","ocr_code_review_recommended","ocr_math_layout_review_recommended"]`), Options: []models.QuestionOption{{OptionKey: "A", Content: "甲", SortOrder: 1}, {OptionKey: "B", Content: "乙", SortOrder: 2}}}
	if err := db.Create(&q).Error; err != nil {
		t.Fatal(err)
	}
	return q
}

func TestSurfaceFingerprintAndAnalysisValidity(t *testing.T) {
	q := &models.Question{Stem: "题干", QuestionType: "single_choice", Options: []models.QuestionOption{{ID: 1, OptionKey: "A", Content: "内容", SortOrder: 1}}}
	fingerprint := questionSurfaceFingerprint(q)
	q.Options[0].ID = 99
	q.UserAnswer = ptrString("B")
	if questionSurfaceFingerprint(q) != fingerprint {
		t.Fatal("attempt/row identity invalidated analysis")
	}
	a := &models.Analysis{SourceSurfaceFingerprint: fingerprint}
	if analysisIsStale(q, a) {
		t.Fatal("same content incorrectly stale")
	}
	q.Options[0].Content = "新内容"
	if !analysisIsStale(q, a) {
		t.Fatal("changed surface accepted as current")
	}
	q.Options[0].Content = "内容"
	q.HasDiagram = true
	q.DiagramDescription = ptrString("依赖箭头由甲指向乙")
	if !analysisIsStale(q, a) {
		t.Fatal("changed diagram accepted as current")
	}
}

func TestNotesPersistenceIsolationIdempotencyAndConflicts(t *testing.T) {
	s, db := integrationService(t)
	ctx := context.Background()
	q1, q2 := seedQuestion(t, db), seedQuestion(t, db)
	input := CreateNoteInput{Content: "个人理解", IdempotencyKey: "retry-key", SourceKind: "personal"}
	note, err := s.CreateNote(ctx, q1.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	retry, err := s.CreateNote(ctx, q1.ID, input)
	if err != nil || retry.ID != note.ID {
		t.Fatal("duplicate create", err)
	}
	other, err := s.CreateNote(ctx, q2.ID, input)
	if err != nil || other.ID == note.ID {
		t.Fatal("question isolation", err)
	}
	if _, err := s.UpdateNote(ctx, q2.ID, note.ID, 1, "越界修改"); !errors.Is(err, repository.ErrNoteConflict) {
		t.Fatal("cross-question write accepted", err)
	}
	updated, err := s.UpdateNote(ctx, q1.ID, note.ID, 1, "修改后的理解")
	if err != nil || updated.Version != 2 {
		t.Fatal(err)
	}
	if _, err := s.UpdateNote(ctx, q1.ID, note.ID, 1, "旧请求"); !errors.Is(err, repository.ErrNoteConflict) {
		t.Fatal("stale version accepted", err)
	}
	message := models.ChatMessage{QuestionID: q1.ID, Role: "assistant", Message: "AI 原始结论"}
	if err := db.Create(&message).Error; err != nil {
		t.Fatal(err)
	}
	aiNote, err := s.CreateNote(ctx, q1.ID, CreateNoteInput{Content: "编辑后的摘录", IdempotencyKey: "excerpt", SourceKind: "ai", SourceMessageID: &message.ID, SourceSnapshot: "伪造原文"})
	if err != nil || aiNote.SourceSnapshot != message.Message {
		t.Fatal("source snapshot not preserved", err)
	}
	if _, err := s.CreateNote(ctx, q2.ID, CreateNoteInput{Content: "越界摘录", IdempotencyKey: "bad-source", SourceKind: "ai", SourceMessageID: &message.ID}); !errors.Is(err, ErrInvalidNote) {
		t.Fatal("cross-question source accepted", err)
	}
	// A new repository instance must read durable records without client state.
	items, err := repository.NewQuestionRepository(db.Session(&gorm.Session{NewDB: true})).ListNotes(q1.ID)
	if err != nil || len(items) != 2 {
		t.Fatal("durability failure", err)
	}
	if err := s.DeleteNote(ctx, q1.ID, note.ID, 1); !errors.Is(err, repository.ErrNoteConflict) {
		t.Fatal("stale delete accepted")
	}
	if err := s.DeleteNote(ctx, q1.ID, note.ID, 2); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteQuestion(ctx, q1.ID); err != nil {
		t.Fatal(err)
	}
	items, err = repository.NewQuestionRepository(db).ListNotes(q1.ID)
	if err != nil || len(items) != 0 {
		t.Fatal("orphan notes", err)
	}
}

func TestCalibrationPreservesEvidenceAndInvalidatesLegacyAnalysis(t *testing.T) {
	s, db := integrationService(t)
	ctx := context.Background()
	q := seedQuestion(t, db)
	if err := db.Create(&models.Analysis{QuestionID: q.ID, Provider: "offline-fixture", ContentJSON: `{ "answer":"A" }`, TaxonomyCandidateSnapshotJSON: `{}`, GeneratedAt: time.Now()}).Error; err != nil {
		t.Fatal(err)
	}
	detail, err := s.UpdateQuestion(ctx, q.ID, UpdateQuestionInput{Stem: ptrString("校准后的题干")})
	if err != nil || !detail.AnalysisStale || derefString(detail.RawOCRText) != "原始证据" {
		t.Fatal("calibration evidence/staleness", err)
	}
	for _, warning := range []string{"missing_options_C", "ocr_code_review_recommended", "ocr_math_layout_review_recommended"} {
		if !hasStructureWarning(detail.StructureWarnings, warning) {
			t.Fatal("lost quality warning", warning)
		}
	}
	a, err := s.GetLatestAnalysis(ctx, q.ID)
	if err != nil || !a.IsStale {
		t.Fatal("legacy analysis accepted as updated", err)
	}
	var jobs int64
	db.Model(&models.Job{}).Count(&jobs)
	if jobs != 0 {
		t.Fatal("calibration scheduled a model call")
	}
	list, err := s.ListQuestions(ctx, repository.QuestionListFilters{})
	if err != nil || list[0].Stem != detail.Stem || !list[0].AnalysisStale {
		t.Fatal("list/detail disagree", err)
	}
	// Only an explicitly queued analysis may replace the stale result.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"completed","analysis":{"answer":"A","summary":"离线重解析样本"}}`))
	}))
	defer server.Close()
	s.aiClientAsync = ai.NewClient(server.URL, 5*time.Second)
	job := &models.Job{JobID: "manual-reanalysis", QuestionID: q.ID, JobType: "analyze", Status: "processing"}
	if err := db.Create(job).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.processAnalysisJob(ctx, job); err != nil {
		t.Fatal(err)
	}
	a, err = s.GetLatestAnalysis(ctx, q.ID)
	if err != nil || a.IsStale {
		t.Fatal("successful current-surface analysis remains stale", err)
	}
	current, err := s.questionRepo.GetByID(q.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Saving the same surface recreates option rows but must not invalidate it.
	_, err = s.UpdateQuestion(ctx, q.ID, UpdateQuestionInput{Stem: &current.Stem, CorrectAnswer: current.CorrectAnswer, Options: current.Options})
	if err != nil {
		t.Fatal(err)
	}
	a, err = s.GetLatestAnalysis(ctx, q.ID)
	if err != nil || a.IsStale {
		t.Fatal("identical calibration incorrectly invalidated analysis", err)
	}
}

func TestInFlightAnalysisCannotOverwriteCalibration(t *testing.T) {
	s, db := integrationService(t)
	ctx := context.Background()
	q := seedQuestion(t, db)
	started, release := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"completed","analysis":{"answer":"A","summary":"离线响应"}}`))
	}))
	defer server.Close()
	s.aiClientAsync = ai.NewClient(server.URL, 5*time.Second)
	job := &models.Job{JobID: "concurrent-analysis", QuestionID: q.ID, JobType: "analysis", Status: "processing"}
	if err := db.Create(job).Error; err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- s.processAnalysisJob(ctx, job) }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("analysis did not start")
	}
	_, editErr := s.UpdateQuestion(ctx, q.ID, UpdateQuestionInput{Stem: ptrString("处理中人工校准"), CorrectAnswer: ptrString("B")})
	close(release)
	if editErr != nil {
		t.Fatal(editErr)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	detail, err := s.GetQuestion(ctx, q.ID)
	if err != nil || detail.Stem != "处理中人工校准" || derefString(detail.CorrectAnswer) != "B" || !detail.AnalysisStale {
		t.Fatal("old task overwrote calibration", detail, err)
	}
	a, err := s.GetLatestAnalysis(ctx, q.ID)
	if err != nil || !a.IsStale {
		t.Fatal("in-flight old analysis accepted", err)
	}
}
