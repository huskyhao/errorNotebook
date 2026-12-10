package repository

import (
	"errors"
	"fmt"
	"time"

	"erro-notebook/backend/internal/models"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type LearningStateRepository struct {
	db *gorm.DB
}

func NewLearningStateRepository(db *gorm.DB) *LearningStateRepository {
	return &LearningStateRepository{db: db}
}

func (r *LearningStateRepository) GetByQuestionID(questionID int64) (*models.QuestionLearningState, error) {
	var state models.QuestionLearningState
	if err := r.db.Where("question_id = ?", questionID).First(&state).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, fmt.Errorf("get learning state: %w", err)
	}
	return &state, nil
}

func (r *LearningStateRepository) Ensure(questionID int64) (*models.QuestionLearningState, error) {
	var state *models.QuestionLearningState
	state, err := r.GetByQuestionID(questionID)
	if err != nil {
		return nil, err
	}
	if state != nil {
		return state, nil
	}
	state = &models.QuestionLearningState{
		QuestionID:   questionID,
		MasteryLevel: 0,
		WeaknessTags: "[]",
		ReviewAdvice: "[]",
	}
	if err := r.db.Create(state).Error; err != nil {
		return nil, fmt.Errorf("create learning state: %w", err)
	}
	return state, nil
}

func (r *LearningStateRepository) Save(state *models.QuestionLearningState) error {
	if err := r.db.Save(state).Error; err != nil {
		return fmt.Errorf("save learning state: %w", err)
	}
	return nil
}

func (r *LearningStateRepository) DeleteByQuestionID(questionID int64) error {
	if err := r.db.Where("question_id = ?", questionID).Delete(&models.QuestionLearningState{}).Error; err != nil {
		return fmt.Errorf("delete learning state: %w", err)
	}
	return nil
}

// Read past unready imports without loading the whole question bank or applying
// the recommendation limit before validating the options and OCR warnings.
func firstMatching[T any](query *gorm.DB, limit int, keep func(*T) bool) ([]T, error) {
	matched := make([]T, 0, limit)
	pageSize := max(16, limit)
	for offset := 0; len(matched) < limit; offset += pageSize {
		var page []T
		if err := query.Session(&gorm.Session{}).Offset(offset).Limit(pageSize).Find(&page).Error; err != nil {
			return nil, err
		}
		for i := range page {
			if keep(&page[i]) {
				matched = append(matched, page[i])
				if len(matched) == limit {
					break
				}
			}
		}
		if len(page) < pageSize {
			break
		}
	}
	return matched, nil
}

func practiceFields(query *gorm.DB) *gorm.DB {
	return query.Select("questions.id, questions.stem, questions.question_type, questions.source_type, questions.ocr_status, questions.structure_warnings")
}

func readyStates(query *gorm.DB, limit int, ready func(*models.Question) bool) ([]models.QuestionLearningState, error) {
	query = query.Select("question_id, weakness_tags").Preload("Question", practiceFields).Preload("Question.Options")
	return firstMatching(query, limit, func(state *models.QuestionLearningState) bool { return ready(&state.Question) })
}

func (r *LearningStateRepository) DueForReview(now time.Time, limit int, ready func(*models.Question) bool) ([]models.QuestionLearningState, int64, error) {
	var states []models.QuestionLearningState
	var total int64
	err := r.db.Transaction(func(tx *gorm.DB) error {
		due := tx.Model(&models.QuestionLearningState{}).Where("next_review_at <= ?", now)
		if err := due.Count(&total).Error; err != nil {
			return err
		}
		var err error
		states, err = readyStates(due.Order("next_review_at ASC, question_id ASC"), limit, ready)
		return err
	})
	if err != nil {
		return nil, 0, fmt.Errorf("list due learning states: %w", err)
	}
	return states, total, nil
}

func (r *LearningStateRepository) RecentWrong(limit int, ready func(*models.Question) bool) ([]models.QuestionLearningState, error) {
	query := r.db.Where("wrong_count > 0").Order("COALESCE(last_practiced_at, updated_at) DESC, question_id DESC")
	return readyStates(query, limit, ready)
}

func (r *LearningStateRepository) WithWeaknessTags(limit int, ready func(*models.Question) bool) ([]models.QuestionLearningState, error) {
	query := r.db.Where("JSON_LENGTH(weakness_tags) > 0").Order("wrong_count DESC, updated_at DESC, question_id DESC")
	return readyStates(query, limit, ready)
}

func (r *LearningStateRepository) NewQuestions(limit int, ready func(*models.Question) bool) ([]models.Question, error) {
	query := practiceFields(r.db.Model(&models.Question{})).Preload("Options").
		Joins("LEFT JOIN question_learning_states ON question_learning_states.question_id = questions.id").
		Where("question_learning_states.id IS NULL OR question_learning_states.last_practiced_at IS NULL").
		Order("questions.id DESC")
	return firstMatching(query, limit, ready)
}

func (r *LearningStateRepository) MixedQuestions(limit int, ready func(*models.Question) bool) ([]models.Question, error) {
	// One shuffle per request. Unready questions may force a second page,
	// which must use the same order as the first.
	shuffle := clause.OrderBy{Expression: gorm.Expr("CRC32(CONCAT(?, ':', questions.id)), questions.id", time.Now().UnixNano())}
	query := practiceFields(r.db.Model(&models.Question{})).Preload("Options").Clauses(shuffle)
	return firstMatching(query, limit, ready)
}
