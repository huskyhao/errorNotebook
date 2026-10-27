package repository

import (
	"erro-notebook/backend/internal/models"
	"errors"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var ErrNoteConflict = errors.New("笔记已被修改或删除，请刷新后重试")

func (r *QuestionRepository) ListNotes(questionID int64) ([]models.QuestionNote, error) {
	items := make([]models.QuestionNote, 0)
	err := r.db.Where("question_id = ?", questionID).Order("created_at desc, id desc").Find(&items).Error
	return items, err
}

func (r *QuestionRepository) CreateNote(note *models.QuestionNote) (*models.QuestionNote, error) {
	if err := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(note).Error; err != nil {
		return nil, err
	}
	var saved models.QuestionNote
	err := r.db.Where("question_id = ? AND idempotency_key = ?", note.QuestionID, note.IdempotencyKey).First(&saved).Error
	return &saved, err
}

func (r *QuestionRepository) UpdateNote(questionID, id int64, version int, content string) (*models.QuestionNote, error) {
	result := r.db.Model(&models.QuestionNote{}).Where("question_id = ? AND id = ? AND version = ?", questionID, id, version).
		Updates(map[string]any{"content": content, "version": gorm.Expr("version + 1")})
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected != 1 {
		return nil, ErrNoteConflict
	}
	var saved models.QuestionNote
	err := r.db.Where("question_id = ? AND id = ?", questionID, id).First(&saved).Error
	return &saved, err
}

func (r *QuestionRepository) DeleteNote(questionID, id int64, version int) error {
	result := r.db.Where("question_id = ? AND id = ? AND version = ?", questionID, id, version).Delete(&models.QuestionNote{})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrNoteConflict
	}
	return nil
}

func (r *QuestionRepository) AssistantMessage(questionID, id int64) (*models.ChatMessage, error) {
	var message models.ChatMessage
	err := r.db.Where("question_id = ? AND id = ? AND role = 'assistant'", questionID, id).First(&message).Error
	return &message, err
}
