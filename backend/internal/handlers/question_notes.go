package handlers

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"erro-notebook/backend/internal/repository"
	"erro-notebook/backend/internal/services"
	"erro-notebook/backend/pkg/response"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func noteError(c *gin.Context, err error) {
	status := http.StatusInternalServerError
	if errors.Is(err, services.ErrQuestionNotFound) || errors.Is(err, gorm.ErrRecordNotFound) {
		status = http.StatusNotFound
	}
	if errors.Is(err, services.ErrInvalidNote) {
		status = http.StatusBadRequest
	}
	if errors.Is(err, repository.ErrNoteConflict) {
		status = http.StatusConflict
	}
	response.Error(c, status, "NOTE_FAILED", err.Error())
}

func (h *QuestionHandler) ListNotes(c *gin.Context) {
	id, ok := parseIDParam(c)
	if !ok {
		return
	}
	items, err := h.questionService.ListNotes(c.Request.Context(), id)
	if err != nil {
		noteError(c, err)
		return
	}
	response.OK(c, items)
}

func (h *QuestionHandler) CreateNote(c *gin.Context) {
	id, ok := parseIDParam(c)
	if !ok {
		return
	}
	var req services.CreateNoteInput
	if err := c.ShouldBindJSON(&req); err != nil {
		noteError(c, services.ErrInvalidNote)
		return
	}
	note, err := h.questionService.CreateNote(c.Request.Context(), id, req)
	if err != nil {
		noteError(c, err)
		return
	}
	response.Created(c, note)
}

func noteID(c *gin.Context) (int64, bool) {
	id, err := strconv.ParseInt(c.Param("noteId"), 10, 64)
	if err != nil || id < 1 {
		noteError(c, services.ErrInvalidNote)
		return 0, false
	}
	return id, true
}

func (h *QuestionHandler) UpdateNote(c *gin.Context) {
	id, ok := parseIDParam(c)
	if !ok {
		return
	}
	nid, ok := noteID(c)
	if !ok {
		return
	}
	var req struct {
		Content string `json:"content"`
		Version int    `json:"version"`
	}
	if c.ShouldBindJSON(&req) != nil {
		noteError(c, services.ErrInvalidNote)
		return
	}
	note, err := h.questionService.UpdateNote(c.Request.Context(), id, nid, req.Version, req.Content)
	if err != nil {
		noteError(c, err)
		return
	}
	response.OK(c, note)
}

func (h *QuestionHandler) DeleteNote(c *gin.Context) {
	id, ok := parseIDParam(c)
	if !ok {
		return
	}
	nid, ok := noteID(c)
	if !ok {
		return
	}
	version, _ := strconv.Atoi(c.Query("version"))
	if err := h.questionService.DeleteNote(c.Request.Context(), id, nid, version); err != nil {
		noteError(c, err)
		return
	}
	response.OK(c, nil)
}

func (h *QuestionHandler) GetImage(c *gin.Context) {
	id, ok := parseIDParam(c)
	if !ok {
		return
	}
	reader, err := h.questionService.OpenQuestionImage(c.Request.Context(), id)
	if err != nil {
		response.Error(c, http.StatusNotFound, "IMAGE_NOT_FOUND", "原图暂不可用")
		return
	}
	defer reader.Close()
	prefix := make([]byte, 512)
	n, _ := io.ReadFull(reader, prefix)
	contentType := http.DetectContentType(prefix[:n])
	if !strings.HasPrefix(contentType, "image/") {
		response.Error(c, http.StatusUnsupportedMediaType, "INVALID_IMAGE", "文件不是可显示的图片")
		return
	}
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Cache-Control", "private, max-age=3600")
	c.DataFromReader(http.StatusOK, -1, contentType, io.MultiReader(bytes.NewReader(prefix[:n]), reader), nil)
}
