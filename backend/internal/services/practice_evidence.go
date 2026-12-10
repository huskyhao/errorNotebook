package services

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"

	"erro-notebook/backend/internal/models"
)

// A legacy manual question (or explicitly accepted similar question) may have
// an answer but no confirmation column. An analysis row makes its origin ambiguous.
func hasConfirmedAnswer(q *models.Question, latest *models.Analysis) bool {
	if strings.TrimSpace(derefString(q.CorrectAnswer)) == "" {
		return false
	}
	if q.ConfirmedAnswerFingerprint != "" {
		return q.ConfirmedAnswerFingerprint == questionSurfaceFingerprint(q)
	}
	return latest == nil && !q.AnalysisStale && (q.SourceType == "manual" || q.SourceType == "ai_generated")
}

type practiceEvidence struct {
	answer   string
	source   string
	analysis *models.Analysis
}

func missingPracticeStem(stem string, warnings []string) bool {
	stem = strings.TrimSpace(stem)
	return stem == "" || stem == "题面提取不完整，请人工校准" || hasStructureWarning(warnings, "stem_missing")
}

func practiceAvailability(q *models.Question) string {
	switch q.OCRStatus {
	case "failed":
		return "failed"
	case "uploaded", "queued", "processing", "pending":
		if q.SourceType == "image" {
			return "recognizing"
		}
	}
	warnings := parseWarnings(q.StructureWarnings)
	if missingPracticeStem(q.Stem, warnings) ||
		hasStructureWarning(warnings, "options_incomplete") || hasStructureWarning(warnings, "options_not_detected") || hasMissingOptionWarning(warnings) {
		return "calibrate"
	}
	kind := normalizeQuestionType(q.QuestionType)
	if kind == models.QuestionTypeSingleChoice || kind == models.QuestionTypeMultipleChoice {
		if len(q.Options) < 2 || hasObviousStructureIssue(kind, q.Options) {
			return "calibrate"
		}
	}
	return "ready"
}

func currentPracticeEvidence(q *models.Question, latest *models.Analysis) practiceEvidence {
	var evidence practiceEvidence
	objective := models.IsObjectiveQuestionType(normalizeQuestionType(q.QuestionType))
	if hasConfirmedAnswer(q, latest) && (!objective || validObjectiveReference(*q, *q.CorrectAnswer)) {
		evidence.answer = strings.TrimSpace(*q.CorrectAnswer)
		evidence.source = "manual"
	}
	if latest == nil || q.AnalysisStatus != "completed" || analysisIsStale(q, latest) {
		return evidence
	}
	if latest.SourceSurfaceFingerprint == "" && (q.HasDiagram || derefString(q.DiagramDescription) != "" || latest.SourceQuestionFingerprint != questionContentFingerprint(q)) {
		return evidence
	}
	answer := strings.TrimSpace(derefString(latest.Answer))
	if answer == "" {
		var payload struct{ Answer string }
		if json.Unmarshal([]byte(latest.ContentJSON), &payload) == nil {
			answer = strings.TrimSpace(payload.Answer)
		}
	}
	if answer != "" && objective && !validObjectiveReference(*q, answer) {
		return evidence
	}
	if evidence.source == "manual" && answer != "" && answer != evidence.answer {
		return evidence
	}
	evidence.analysis = latest
	if evidence.source == "" && answer != "" {
		evidence.answer, evidence.source = answer, "analysis"
	}
	return evidence
}

func briefQuestion(q *models.Question) QuestionBrief {
	return QuestionBrief{ID: q.ID, Stem: q.Stem, QuestionType: normalizeQuestionType(q.QuestionType), Options: q.Options,
		HasDiagram: q.HasDiagram, DiagramDescription: derefString(q.DiagramDescription)}
}

func (q QuestionBrief) fingerprint() string {
	// Use the same option normalization as analysis. A newly available reference
	// answer may grade a practice in progress without changing the presented prompt.
	surface := questionSurfaceFingerprint(&models.Question{Stem: q.Stem, QuestionType: q.QuestionType, Options: q.Options})
	return fmt.Sprintf("%s:%t:%s", surface, q.HasDiagram, q.DiagramDescription)
}

func (q QuestionBrief) snapshot() *string {
	data, _ := json.Marshal(q)
	snapshot := string(data)
	return &snapshot
}

func presentedQuestion(item *models.PracticeSessionQuestion) QuestionBrief {
	var brief QuestionBrief
	if item.QuestionSnapshot != nil && json.Unmarshal([]byte(*item.QuestionSnapshot), &brief) == nil {
		return brief
	}
	return briefQuestion(&item.Question)
}

func (e practiceEvidence) fingerprint(q QuestionBrief) string {
	var analysisID int64
	if e.analysis != nil {
		analysisID = e.analysis.ID
	}
	data, _ := json.Marshal([]any{q.fingerprint(), e.source, e.answer, analysisID})
	return fmt.Sprintf("sha256:%x", sha256.Sum256(data))
}

func attemptReviewWarning(item *models.PracticeSessionQuestion, evidence practiceEvidence, current *models.Question) string {
	if item.QuestionSnapshot == nil {
		return "missing_attempt_snapshot"
	}
	if item.ReviewBasisFingerprint != evidence.fingerprint(briefQuestion(current)) {
		return "attempt_basis_changed"
	}
	return ""
}

func validObjectiveReference(q models.Question, answer string) bool {
	kind := normalizeQuestionType(q.QuestionType)
	switch kind {
	case models.QuestionTypeSingleChoice, models.QuestionTypeMultipleChoice:
		keys := normalizeChoiceSet(answer)
		if len(keys) == 0 || (kind == models.QuestionTypeSingleChoice && len(keys) != 1) {
			return false
		}
		options := make(map[string]bool, len(q.Options))
		for _, o := range q.Options {
			options[strings.ToUpper(strings.TrimSpace(o.OptionKey))] = strings.TrimSpace(o.Content) != ""
		}
		for _, key := range keys {
			if !options[key] {
				return false
			}
		}
		return true
	case models.QuestionTypeTrueFalse:
		_, ok := normalizeTrueFalse(answer)
		return ok
	case models.QuestionTypeFillBlank:
		for _, option := range parseAcceptedBlankAnswers(answer) {
			if strings.TrimSpace(option) != "" {
				return true
			}
		}
	}
	return false
}
