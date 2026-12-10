package services

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"erro-notebook/backend/internal/integrations/ai"
	"gorm.io/gorm"
)

var ErrAttemptNotFound = errors.New("submitted practice attempt not found for this question")

func (s *QuestionService) studyReviewContext(questionID int64, attemptID *int64) (ai.AgentContext, string, error) {
	var result ai.AgentContext
	q, err := s.questionRepo.GetByID(questionID)
	if err != nil {
		return result, "", err
	}
	if q == nil {
		return result, "", ErrQuestionNotFound
	}
	latest, err := s.analysisRepo.GetLatestByQuestionID(questionID)
	if err != nil {
		return result, "", err
	}
	basis := currentPracticeEvidence(q, latest)
	answer := derefString(q.UserAnswer)
	if attemptID != nil {
		item, err := s.questionRepo.SubmittedAttempt(questionID, *attemptID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return result, "", ErrAttemptNotFound
		}
		if err != nil {
			return result, "", err
		}
		if warning := attemptReviewWarning(item, basis, q); warning != "" {
			return result, warning, nil
		}
		answer = derefString(item.UserAnswer)
	}
	result.Warnings = parseWarnings(q.StructureWarnings)
	result.Question = toAIStructuredQuestion(q, result.Warnings)
	result.Question.SuggestedAnswer = basis.answer
	result.LatestAnswer = answer
	result.ReferenceAnswer, result.ReferenceAnswerSource = basis.answer, basis.source
	if basis.analysis != nil {
		var payload ai.AnalysisPayload
		if err := json.Unmarshal([]byte(basis.analysis.ContentJSON), &payload); err != nil {
			return result, "", err
		}
		result.Analysis = &payload
	}
	data, _ := json.Marshal([]any{questionID, attemptID, answer, basis.fingerprint(briefQuestion(q))})
	result.ContentFingerprint = fmt.Sprintf("sha256:%x", sha256.Sum256(data))
	result.Version = result.ContentFingerprint
	return result, "", nil
}

func (s *QuestionService) runStudyReview(ctx context.Context, questionID int64, attemptID *int64) (*ai.AgentActionResponse, error) {
	evidence, warning, err := s.studyReviewContext(questionID, attemptID)
	if err != nil {
		return nil, err
	}
	trace := fmt.Sprintf("trace_review_%d", time.Now().UnixNano())
	if warning != "" {
		return &ai.AgentActionResponse{TraceID: trace, QuestionID: questionID, Action: "study_review", Status: "needs_input", Warnings: []string{warning}}, nil
	}
	client := s.aiClientAsync
	if client == nil {
		client = s.aiClient
	}
	if client == nil {
		return nil, ErrAIUnavailable
	}
	resp, err := client.AgentAction(ctx, ai.AgentActionRequest{TraceID: trace, QuestionID: questionID, Action: "study_review", Context: evidence})
	if err != nil || resp.Status != "completed" {
		return resp, err
	}
	current, warning, err := s.studyReviewContext(questionID, attemptID)
	if err != nil {
		return nil, err
	}
	if warning != "" || current.ContentFingerprint != evidence.ContentFingerprint {
		if warning == "" {
			warning = "review_context_changed"
		}
		resp.Status, resp.Result, resp.Warnings = "needs_input", nil, []string{warning}
	}
	return resp, nil
}
