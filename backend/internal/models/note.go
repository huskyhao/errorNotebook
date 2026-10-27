package models

import "time"

// QuestionNote keeps the original excerpt separately from the editable note.
type QuestionNote struct {
	ID              int64     `gorm:"primaryKey" json:"id"`
	QuestionID      int64     `gorm:"not null;uniqueIndex:idx_note_request;index" json:"questionId"`
	IdempotencyKey  string    `gorm:"type:varchar(128);not null;uniqueIndex:idx_note_request" json:"-"`
	Content         string    `gorm:"type:mediumtext;not null" json:"content"`
	SourceKind      string    `gorm:"type:varchar(16);not null" json:"sourceKind"`
	SourceMessageID *int64    `json:"sourceMessageId,omitempty"`
	SourceLabel     string    `gorm:"type:varchar(128)" json:"sourceLabel,omitempty"`
	SourceSnapshot  string    `gorm:"type:mediumtext" json:"sourceSnapshot,omitempty"`
	Version         int       `gorm:"not null;default:1" json:"version"`
	CreatedAt       time.Time `json:"createdAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
}
