package services

import (
	"context"
	"erro-notebook/backend/internal/models"
	"erro-notebook/backend/internal/repository"
	"errors"
	"io"
	"strings"
	"unicode/utf8"
)

var ErrInvalidNote = errors.New("笔记内容或来源无效（内容最多 20000 字，保存请求必须有幂等键）")

type CreateNoteInput struct {
	Content         string `json:"content"`
	IdempotencyKey  string `json:"idempotencyKey"`
	SourceKind      string `json:"sourceKind"`
	SourceMessageID *int64 `json:"sourceMessageId"`
	SourceLabel     string `json:"sourceLabel"`
	SourceSnapshot  string `json:"sourceSnapshot"`
}

func validNoteContent(content string) bool {
	return strings.TrimSpace(content) != "" && utf8.RuneCountInString(content) <= 20000
}

func (s *QuestionService) ListNotes(ctx context.Context, questionID int64) ([]models.QuestionNote, error) {
	if err := s.AuthorizeQuestion(ctx, questionID); err != nil {
		return nil, err
	}
	return s.questionRepo.ListNotes(questionID)
}

func (s *QuestionService) CreateNote(ctx context.Context, questionID int64, input CreateNoteInput) (*models.QuestionNote, error) {
	if !validNoteContent(input.Content) || strings.TrimSpace(input.IdempotencyKey) == "" || len(input.IdempotencyKey) > 128 {
		return nil, ErrInvalidNote
	}
	if input.SourceKind == "" {
		input.SourceKind = "personal"
	}
	if input.SourceKind != "personal" && input.SourceKind != "ai" {
		return nil, ErrInvalidNote
	}
	var saved *models.QuestionNote
	err := s.questionRepo.Mutate(questionID, func(_ *models.Question, repo *repository.QuestionRepository) error {
		if input.SourceKind == "personal" {
			input.SourceMessageID = nil
			input.SourceSnapshot = ""
			input.SourceLabel = ""
		}
		if input.SourceKind == "ai" {
			if input.SourceMessageID != nil {
				message, err := repo.AssistantMessage(questionID, *input.SourceMessageID)
				if err != nil {
					return ErrInvalidNote
				}
				input.SourceSnapshot = message.Message
				input.SourceLabel = "AI 回答"
			}
			if strings.TrimSpace(input.SourceSnapshot) == "" || utf8.RuneCountInString(input.SourceSnapshot) > 200000 || utf8.RuneCountInString(input.SourceLabel) > 128 {
				return ErrInvalidNote
			}
		}
		var err error
		saved, err = repo.CreateNote(&models.QuestionNote{QuestionID: questionID, Content: strings.TrimSpace(input.Content), IdempotencyKey: input.IdempotencyKey, SourceKind: input.SourceKind, SourceMessageID: input.SourceMessageID, SourceLabel: input.SourceLabel, SourceSnapshot: input.SourceSnapshot, Version: 1})
		return err
	})
	return saved, err
}

func (s *QuestionService) UpdateNote(ctx context.Context, questionID, id int64, version int, content string) (*models.QuestionNote, error) {
	if !validNoteContent(content) || version < 1 {
		return nil, ErrInvalidNote
	}
	if err := s.AuthorizeQuestion(ctx, questionID); err != nil {
		return nil, err
	}
	return s.questionRepo.UpdateNote(questionID, id, version, strings.TrimSpace(content))
}

func (s *QuestionService) DeleteNote(ctx context.Context, questionID, id int64, version int) error {
	if version < 1 {
		return ErrInvalidNote
	}
	if err := s.AuthorizeQuestion(ctx, questionID); err != nil {
		return err
	}
	return s.questionRepo.DeleteNote(questionID, id, version)
}

func (s *QuestionService) OpenQuestionImage(ctx context.Context, id int64) (io.ReadCloser, error) {
	question, err := s.questionRepo.GetByID(id)
	if err != nil {
		return nil, err
	}
	if question == nil || question.ImagePath == nil || s.objectStorage == nil {
		return nil, ErrQuestionNotFound
	}
	return s.objectStorage.Open(ctx, *question.ImagePath)
}
