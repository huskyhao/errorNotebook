package repository

import (
	"fmt"

	"erro-notebook/backend/internal/models"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type PracticeSessionRepository struct {
	db *gorm.DB
}

func NewPracticeSessionRepository(db *gorm.DB) *PracticeSessionRepository {
	return &PracticeSessionRepository{db: db}
}

func (r *PracticeSessionRepository) Create(session *models.PracticeSession) error {
	if err := r.db.Create(session).Error; err != nil {
		return fmt.Errorf("create practice session: %w", err)
	}
	return nil
}

func (r *PracticeSessionRepository) WithLockedSession(id int64, fn func(*models.PracticeSession, *PracticeSessionRepository) error) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		var session models.PracticeSession
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&session, id).Error; err != nil {
			return fmt.Errorf("load practice session: %w", err)
		}
		return fn(&session, NewPracticeSessionRepository(tx))
	})
}

func (r *PracticeSessionRepository) GetByID(id int64) (*models.PracticeSession, error) {
	var session models.PracticeSession
	if err := r.db.
		Preload("Questions", func(db *gorm.DB) *gorm.DB {
			return db.Order("order_index asc")
		}).
		Preload("Questions.Question.Options").
		First(&session, id).Error; err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, nil
		}
		return nil, fmt.Errorf("get practice session: %w", err)
	}
	return &session, nil
}

func (r *PracticeSessionRepository) List(status string) ([]models.PracticeSessionListItem, error) {
	query := r.db.Table("practice_sessions AS s").
		Joins("LEFT JOIN practice_session_questions AS p ON p.session_id = s.id").
		Group("s.id")
	if status != "" {
		query = query.Where("s.status = ?", status)
	}
	if status == "in_progress" {
		query = query.Having("COUNT(p.id) > 0")
	}
	var sessions []models.PracticeSessionListItem
	// Historical sessions have no stored denominator. Count their recorded
	// decisions, preserving the grades they actually received.
	if err := query.Select(`s.id, s.name, s.status, s.created_at,
		CASE WHEN s.status = 'in_progress' THEN COUNT(p.id) ELSE s.total_count END AS total_count,
		COUNT(CASE WHEN p.status NOT IN ('unanswered', 'skipped') AND p.user_answer REGEXP '[^[:space:]]' THEN 1 END) AS answered_count,
		CASE WHEN s.graded_count IS NULL THEN COUNT(CASE WHEN p.is_correct = 1 AND (p.status <> 'skipped' OR p.max_score IS NOT NULL) THEN 1 END)
		     ELSE s.correct_count END AS correct_count,
		COALESCE(s.graded_count, COUNT(CASE WHEN p.is_correct IS NOT NULL AND (p.status <> 'skipped' OR p.max_score IS NOT NULL) THEN 1 END)) AS graded_count`).
		Order("s.created_at DESC, s.id DESC").
		Find(&sessions).Error; err != nil {
		return nil, fmt.Errorf("list practice sessions: %w", err)
	}
	return sessions, nil
}

func (r *PracticeSessionRepository) Update(session *models.PracticeSession) error {
	if err := r.db.Omit(clause.Associations).Save(session).Error; err != nil {
		return fmt.Errorf("update practice session: %w", err)
	}
	return nil
}

func (r *PracticeSessionRepository) UpdateQuestion(item *models.PracticeSessionQuestion) error {
	if err := r.db.Omit(clause.Associations).Save(item).Error; err != nil {
		return fmt.Errorf("update practice session question: %w", err)
	}
	return nil
}

func (r *PracticeSessionRepository) LatestAnalysis(id int64) (*models.Analysis, error) {
	return NewAnalysisRepository(r.db).GetLatestByQuestionID(id)
}

func (r *PracticeSessionRepository) UpdateLearning(id int64, apply func(*models.QuestionLearningState)) error {
	state := models.QuestionLearningState{QuestionID: id, WeaknessTags: "[]", ReviewAdvice: "[]"}
	if err := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&state).Error; err != nil {
		return err
	}
	var current models.QuestionLearningState
	if err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Where("question_id = ?", id).First(&current).Error; err != nil {
		return err
	}
	apply(&current)
	return r.db.Omit(clause.Associations).Save(&current).Error
}

func (r *PracticeSessionRepository) PreviousAnswer(q *models.Question) (*string, error) {
	var item models.PracticeSessionQuestion
	query := r.db.Select("practice_session_questions.user_answer").
		Joins("JOIN practice_sessions s ON s.id = practice_session_questions.session_id").
		Where("s.status = 'submitted' AND question_id = ? AND TRIM(user_answer) <> ''", q.ID)
	if q.UserAnsweredAt != nil && q.UserAnswer != nil && *q.UserAnswer != "" {
		query = query.Where("s.updated_at >= ?", *q.UserAnsweredAt)
	}
	err := query.Order("s.updated_at DESC, practice_session_questions.id DESC").Take(&item).Error
	if err == gorm.ErrRecordNotFound {
		return q.UserAnswer, nil
	}
	return item.UserAnswer, err
}

func (r *PracticeSessionRepository) FindQuestion(sessionID int64, orderIndex int) (*models.PracticeSessionQuestion, error) {
	var item models.PracticeSessionQuestion
	if err := r.db.
		Where("session_id = ? AND order_index = ?", sessionID, orderIndex).
		First(&item).Error; err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, nil
		}
		return nil, fmt.Errorf("find practice session question: %w", err)
	}
	return &item, nil
}

func (r *PracticeSessionRepository) ListQuestionsBySession(sessionID int64) ([]models.PracticeSessionQuestion, error) {
	var items []models.PracticeSessionQuestion
	if err := r.db.
		Where("session_id = ?", sessionID).
		Order("order_index asc").
		Preload("Question.Options").
		Find(&items).Error; err != nil {
		return nil, fmt.Errorf("list practice session questions: %w", err)
	}
	return items, nil
}

func (r *PracticeSessionRepository) GetQuestionByID(questionID int64) (*models.Question, error) {
	var question models.Question
	if err := r.db.
		Preload("Options").
		First(&question, questionID).Error; err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, nil
		}
		return nil, fmt.Errorf("get question: %w", err)
	}
	return &question, nil
}
