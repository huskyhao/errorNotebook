package services

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"strings"
	"time"

	"erro-notebook/backend/internal/integrations/ai"
	"erro-notebook/backend/internal/models"
	"erro-notebook/backend/internal/repository"
)

// StartTaskWorkers starts database-backed workers. Jobs remain queued in the
// database when the process exits, and expired processing leases are reclaimed
// on the next startup.
func (s *QuestionService) StartTaskWorkers(ctx context.Context, count int, pollInterval, staleAfter time.Duration) {
	if count < 1 {
		count = 1
	}
	if pollInterval <= 0 {
		pollInterval = 2 * time.Second
	}
	if staleAfter <= 0 {
		staleAfter = 10 * time.Minute
	}
	for workerID := 1; workerID <= count; workerID++ {
		go s.taskWorkerLoop(ctx, workerID, pollInterval, staleAfter)
	}
}

func (s *QuestionService) taskWorkerLoop(ctx context.Context, workerID int, pollInterval, staleAfter time.Duration) {
	log.Printf("[task-worker] started worker=%d", workerID)
	for {
		if ctx.Err() != nil {
			return
		}
		job, err := s.jobRepo.ClaimNext(time.Now(), staleAfter)
		if err != nil {
			log.Printf("[task-worker] claim failed worker=%d: %v", workerID, err)
			sleepContext(ctx, pollInterval)
			continue
		}
		if job == nil {
			sleepContext(ctx, pollInterval)
			continue
		}
		s.updateBatchItem(job.JobID, "processing", job.ProcessingStage, "")
		readyAt := job.CreatedAt
		if job.NextRunAt != nil && job.NextRunAt.After(readyAt) {
			readyAt = *job.NextRunAt
		}
		log.Printf("[task-worker] event=task.claimed worker=%d job=%s question_id=%d type=%s attempt=%d ready_wait_ms=%d job_age_ms=%d", workerID, job.JobID, job.QuestionID, job.JobType, job.Attempts, time.Since(readyAt).Milliseconds(), time.Since(job.CreatedAt).Milliseconds())
		s.processClaimedJob(ctx, job)
	}
}

func (s *QuestionService) processClaimedJob(parent context.Context, job *models.Job) {
	startedAt := time.Now()
	ctx, cancel := context.WithTimeout(parent, 5*time.Minute)
	defer cancel()

	var err error
	switch job.JobType {
	case "ocr":
		err = s.processOCRJob(ctx, job)
	case "analyze":
		err = s.processAnalysisJob(ctx, job)
	default:
		err = fmt.Errorf("unsupported job type: %s", job.JobType)
	}
	if err == nil {
		log.Printf("[task-worker] event=task.completed job=%s question_id=%d type=%s attempt=%d duration_ms=%d", job.JobID, job.QuestionID, job.JobType, job.Attempts, time.Since(startedAt).Milliseconds())
		return
	}
	log.Printf("[task-worker] event=task.failed job=%s question_id=%d type=%s attempt=%d duration_ms=%d", job.JobID, job.QuestionID, job.JobType, job.Attempts, time.Since(startedAt).Milliseconds())
	s.failOrRetryJob(job, err)
}

func (s *QuestionService) processOCRJob(ctx context.Context, job *models.Job) error {
	question, err := s.questionRepo.GetByID(job.QuestionID)
	if err != nil || question == nil {
		return fmt.Errorf("load question: %w", err)
	}
	if err := s.runOCRObject(ctx, question, job); err != nil {
		return err
	}
	if question.OCRStatus == "needs_review" {
		job.ProcessingStage = "needs_review"
		_ = s.jobRepo.Update(markJobNeedsReview(job))
		s.updateBatchItem(job.JobID, "needs_review", "needs_review", "")
		return nil
	}
	// A usable stem may continue into AI even when OCR confidence or options
	// need review. The warning remains on Question for the UI to display.
	job.ProcessingStage = "completed"
	_ = s.jobRepo.Update(markJobCompleted(job))
	s.updateBatchItem(job.JobID, "processing", "analysis_queued", "")
	if _, err := s.AnalyzeQuestion(ctx, question.ID); err != nil {
		return fmt.Errorf("enqueue analysis: %w", err)
	}
	return nil
}

func (s *QuestionService) processAnalysisJob(ctx context.Context, job *models.Job) error {
	question, err := s.questionRepo.GetByID(job.QuestionID)
	if err != nil || question == nil {
		return fmt.Errorf("load question: %w", err)
	}
	if existing, err := s.analysisRepo.GetByJobID(job.JobID); err != nil {
		return err
	} else if existing != nil {
		status := "completed"
		if analysisIsStale(question, existing) {
			status = "pending"
		}
		_ = s.questionRepo.UpdateFields(question.ID, map[string]any{"analysis_status": status})
		_ = s.jobRepo.Update(markJobCompleted(job))
		s.updateBatchItemByQuestion(job.QuestionID, "completed", "completed", "")
		return nil
	}
	if err := s.questionRepo.Mutate(question.ID, func(current *models.Question, repo *repository.QuestionRepository) error {
		current.AnalysisStatus = "processing"
		question = current
		return repo.Update(current)
	}); err != nil {
		return fmt.Errorf("mark analysis processing: %w", err)
	}
	job.ProcessingStage = "analysis"
	warnings := parseWarnings(question.StructureWarnings)
	var categories []models.Category
	var tags []models.Tag
	if s.categoryRepo != nil {
		categories, _ = s.categoryRepo.List()
	}
	if s.tagRepo != nil {
		tags, _ = s.tagRepo.List()
	}
	categoryCandidates := categoryNamesForAI(categories)
	req := aiAnalyzeRequest(question, warnings, categoryCandidates, tagNames(tags))
	sourceSurface := questionSurfaceFingerprint(question)
	imagePath, cleanup, err := s.materializeQuestionImage(ctx, question)
	if err != nil {
		return err
	}
	defer cleanup()
	aiStartedAt := time.Now()
	log.Printf("[task-worker] event=analysis.ai.started job=%s question_id=%d trace_id=%s has_image=%t", job.JobID, question.ID, req.TraceID, imagePath != "")
	resp, err := s.aiClientAsync.AnalyzeQuestion(ctx, req, imagePath)
	if err != nil {
		log.Printf("[task-worker] event=analysis.ai.failed job=%s question_id=%d trace_id=%s duration_ms=%d", job.JobID, question.ID, req.TraceID, time.Since(aiStartedAt).Milliseconds())
		return fmt.Errorf("call ai service: %w", err)
	}
	log.Printf("[task-worker] event=analysis.ai.completed job=%s question_id=%d trace_id=%s duration_ms=%d llm_ms=%d", job.JobID, question.ID, req.TraceID, time.Since(aiStartedAt).Milliseconds(), resp.Cost["llmMs"])
	if isPlaceholderAnalysisAnswer(question.QuestionType, resp.Analysis.Answer) {
		return fmt.Errorf("validate analysis answer: subjective answer is a placeholder")
	}
	suggestion := s.validateTaxonomySuggestion(resp.Analysis.TaxonomySuggestion)
	if suggestion != nil {
		s.ensureSuggestedTags(suggestion)
		suggestion = s.validateTaxonomySuggestion(suggestion)
	}
	resp.Analysis.TaxonomySuggestion = suggestion
	contentJSON, err := json.Marshal(resp.Analysis)
	if err != nil {
		return fmt.Errorf("marshal analysis: %w", err)
	}
	answer := resp.Analysis.Answer
	jobID := job.JobID
	snapshot, _ := json.Marshal(map[string]any{"categoryCandidates": categoryCandidates, "tagCandidates": tagNames(tags)})
	changed := false
	if err := s.questionRepo.Mutate(question.ID, func(current *models.Question, repo *repository.QuestionRepository) error {
		changed = questionSurfaceFingerprint(current) != sourceSurface
		fingerprint := sourceSurface
		if !changed {
			current.AnalysisStatus = resp.Status
			if current.AnalysisStatus == "" {
				current.AnalysisStatus = "completed"
			}
			previous, err := repo.LatestAnalysis(current.ID)
			if err != nil {
				return err
			}
			if hasConfirmedAnswer(current, previous) {
				current.ConfirmedAnswerFingerprint = questionSurfaceFingerprint(current)
			} else if answer != "" {
				current.ConfirmedAnswerFingerprint = ""
				current.CorrectAnswer = &answer
			}
			current.AnalysisStale = false
			fingerprint = questionSurfaceFingerprint(current)
		} else {
			current.AnalysisStale = true
			current.AnalysisStatus = "pending"
		}
		if err := repo.CreateAnalysis(&models.Analysis{
			QuestionID: question.ID, JobID: &jobID, Provider: "ai-service", Answer: &answer, ContentJSON: string(contentJSON),
			SourceQuestionFingerprint: questionContentFingerprint(question), SourceSurfaceFingerprint: fingerprint,
			TaxonomyCandidateSnapshotJSON: string(snapshot), GeneratedAt: time.Now(),
		}); err != nil {
			return err
		}
		question = current
		return repo.Update(current)
	}); err != nil {
		return fmt.Errorf("save question analysis status: %w", err)
	}
	if changed {
		job.ProcessingStage = "needs_review"
		_ = s.jobRepo.Update(markJobNeedsReview(job))
		s.updateBatchItemByQuestion(job.QuestionID, "needs_review", "needs_review", "题面已校准，请手动重新解析")
		return nil
	}
	// AI taxonomy is the default when the question has no manual taxonomy yet.
	// The user can still adjust it later from the detail panel; a manual choice
	// is never overwritten by a later analysis.
	if suggestion := resp.Analysis.TaxonomySuggestion; !changed && suggestion != nil &&
		(question.CategoryID == nil && len(question.Tags) == 0) &&
		(suggestion.CategoryID != nil || len(suggestion.TagIDs) > 0) {
		if err := s.questionRepo.ApplyTaxonomy(question.ID, suggestion.CategoryID, suggestion.TagIDs); err != nil {
			log.Printf("[task-worker] auto-apply taxonomy failed question=%d: %v", question.ID, err)
		}
	}
	if resp.Status == "needs_review" {
		job.ProcessingStage = "needs_review"
		_ = s.jobRepo.Update(markJobNeedsReview(job))
	} else {
		job.ProcessingStage = "completed"
		_ = s.jobRepo.Update(markJobCompleted(job))
	}
	if resp.Status == "needs_review" {
		s.updateBatchItem(job.JobID, "needs_review", "needs_review", "")
		s.updateBatchItemByQuestion(job.QuestionID, "needs_review", "needs_review", "")
	} else {
		s.updateBatchItem(job.JobID, "completed", "completed", "")
		s.updateBatchItemByQuestion(job.QuestionID, "completed", "completed", "")
	}
	return nil
}

func isPlaceholderAnalysisAnswer(questionType string, answer string) bool {
	switch questionType {
	case models.QuestionTypeSubjective, models.QuestionTypeShortAnswer, models.QuestionTypeEssay, models.QuestionTypeCalculation:
	default:
		return false
	}
	compact := strings.ToLower(strings.TrimSpace(answer))
	replacer := strings.NewReplacer(
		" ", "", "\t", "", "\r", "", "\n", "", "，", "", "。", "", ",", "", ".", "",
		"：", "", ":", "", "；", "", ";", "", "！", "", "!", "", "？", "", "?", "",
	)
	compact = replacer.Replace(compact)
	if compact == "" {
		return false
	}
	for _, marker := range []string{
		"参考答案见解析", "答案见解析", "详见解析", "见下文解析", "见后续解析",
		"待人工核对", "待补充", "暂无参考答案", "自行作答",
	} {
		if strings.Contains(compact, marker) {
			return true
		}
	}
	return compact == "略" || compact == "无" || compact == "未知" || compact == "无法确定"
}

func aiAnalyzeRequest(question *models.Question, warnings []string, categoryCandidates []string, tagCandidates []string) ai.AnalyzeQuestionRequest {
	return ai.AnalyzeQuestionRequest{
		QuestionID: question.ID,
		TraceID:    fmt.Sprintf("trace_analyze_%d", time.Now().UnixNano()),
		Question:   toAIStructuredQuestion(question, warnings),
		UserAnswer: derefString(question.UserAnswer),
		Context: map[string]any{
			"sourceType": question.SourceType, "structureWarnings": warnings,
			"structureConfidence": question.StructureConfidence, "parseSource": question.ParseSource,
			"structureMayBePartial": hasStructureWarning(warnings, "options_incomplete") || hasMissingOptionWarning(warnings),
			"categoryCandidates":    categoryCandidates, "tagCandidates": tagCandidates,
		},
	}
}

func (s *QuestionService) materializeQuestionImage(ctx context.Context, question *models.Question) (string, func(), error) {
	// An imported image is useful to the vision model even when OCR classified
	// it as a text-only question. HasDiagram describes the parsed structure; it
	// must not decide whether the original evidence is sent to AI.
	if question == nil || question.ImagePath == nil {
		return "", func() {}, nil
	}
	reader, err := s.openQuestionImage(ctx, *question.ImagePath)
	if err != nil {
		return "", func() {}, fmt.Errorf("open question image: %w", err)
	}
	temp, err := os.CreateTemp("", "erro-analysis-*")
	if err != nil {
		reader.Close()
		return "", func() {}, fmt.Errorf("create analysis image: %w", err)
	}
	path := temp.Name()
	cleanup := func() { temp.Close(); reader.Close(); os.Remove(path) }
	if _, err := io.Copy(temp, reader); err != nil {
		cleanup()
		return "", func() {}, fmt.Errorf("materialize question image: %w", err)
	}
	if err := temp.Close(); err != nil {
		reader.Close()
		os.Remove(path)
		return "", func() {}, fmt.Errorf("close analysis image: %w", err)
	}
	return path, cleanup, nil
}

func (s *QuestionService) openQuestionImage(ctx context.Context, key string) (io.ReadCloser, error) {
	if s.objectStorage != nil {
		if reader, err := s.objectStorage.Open(ctx, key); err == nil {
			return reader, nil
		}
	}
	// Compatibility for questions imported before object storage was added.
	// ImagePath is server-managed data, never a client-supplied path.
	if strings.TrimSpace(key) != "" {
		return os.Open(key)
	}
	return nil, fmt.Errorf("image object is unavailable")
}

func (s *QuestionService) failOrRetryJob(job *models.Job, err error) {
	message := strings.TrimSpace(err.Error())
	code := "TASK_FAILED"
	if job.JobType == "ocr" {
		code = "OCR_FAILED"
	} else if job.JobType == "analyze" {
		code = "ANALYZE_FAILED"
	}
	if job.Attempts < maxJobAttempts(job) && shouldRetryJobError(err) {
		next := time.Now().Add(retryDelay(job.Attempts))
		job.Status = "queued"
		job.NextRunAt = &next
		job.LockedAt = nil
		job.ProcessingStage = "retry_wait"
		job.ErrorCode = &code
		job.ErrorMessage = &message
		_ = s.jobRepo.Update(job)
		s.updateBatchItem(job.JobID, "queued", "retry_wait", message)
		log.Printf("[task-worker] retry scheduled job=%s attempt=%d next=%s error=%s", job.JobID, job.Attempts, next.Format(time.RFC3339), message)
		return
	}
	markJobFailed(job, code, message)
	job.LockedAt = nil
	_ = s.jobRepo.Update(job)
	if job.JobType == "ocr" {
		s.markQuestionOCRFailed(job.QuestionID)
	} else if job.JobType == "analyze" {
		_ = s.questionRepo.UpdateFields(job.QuestionID, map[string]any{"analysis_status": "failed"})
	}
	s.updateBatchItem(job.JobID, "failed", "failed", message)
	s.updateBatchItemByQuestion(job.QuestionID, "failed", "failed", message)
	log.Printf("[task-worker] terminal failure job=%s error=%s", job.JobID, message)
}

func shouldRetryJobError(err error) bool {
	var remoteErr *ai.RemoteError
	if errors.As(err, &remoteErr) {
		return remoteErr.Retryable
	}
	return true
}

func (s *QuestionService) updateBatchItem(jobID, status, stage, message string) {
	if s.batchRepo == nil {
		return
	}
	item, err := s.batchRepo.GetItemByJobID(jobID)
	if err != nil || item == nil {
		return
	}
	item.Status = status
	item.ProcessingStage = stage
	if strings.TrimSpace(message) == "" {
		item.ErrorMsg = nil
	} else {
		value := strings.TrimSpace(message)
		item.ErrorMsg = &value
	}
	if err := s.batchRepo.UpdateItem(item); err != nil {
		log.Printf("[task-worker] update batch item failed job=%s: %v", jobID, err)
	}
}

func (s *QuestionService) updateBatchItemByQuestion(questionID int64, status, stage, message string) {
	if s.batchRepo == nil {
		return
	}
	item, err := s.batchRepo.GetItemByQuestionID(questionID)
	if err != nil || item == nil {
		return
	}
	item.Status = status
	item.ProcessingStage = stage
	if strings.TrimSpace(message) == "" {
		item.ErrorMsg = nil
	} else {
		value := strings.TrimSpace(message)
		item.ErrorMsg = &value
	}
	if err := s.batchRepo.UpdateItem(item); err != nil {
		log.Printf("[task-worker] update batch item by question failed question=%d: %v", questionID, err)
	}
}

func maxJobAttempts(job *models.Job) int {
	if job.MaxAttempts <= 0 {
		return 3
	}
	return job.MaxAttempts
}

func retryDelay(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	delay := time.Duration(1<<minInt(attempt, 5)) * time.Second
	if delay > time.Minute {
		return time.Minute
	}
	return delay
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func sleepContext(ctx context.Context, duration time.Duration) {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}
