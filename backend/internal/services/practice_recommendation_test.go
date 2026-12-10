package services

import (
	"slices"
	"testing"
	"time"

	"erro-notebook/backend/internal/models"
)

func TestRecommendationsFillFromReadyQuestions(t *testing.T) {
	_, practice, db := practiceFixture(t)
	now := time.Now().Truncate(time.Second)
	var readyIDs []int64
	const readyCount, blockedCount = 8, 18
	for i := 0; i < readyCount+blockedCount; i++ {
		q := choiceFixture(t, db)
		due, wrong := now, 1
		if i < readyCount {
			readyIDs = append(readyIDs, q.ID)
		} else {
			// Put unavailable candidates first by due date, wrong count and ID.
			due, wrong = now.Add(-time.Hour), 2
			var err error
			switch i % 3 {
			case 0:
				err = db.Model(&q).Update("structure_warnings", `["missing_options_C"]`).Error
			case 1:
				err = db.Model(&q).Update("ocr_status", "failed").Error
			case 2:
				err = db.Where("question_id = ? AND option_key = ?", q.ID, "A").Delete(&models.QuestionOption{}).Error
			}
			if err != nil {
				t.Fatal(err)
			}
		}
		state := models.QuestionLearningState{QuestionID: q.ID, NextReviewAt: &due, WrongCount: wrong,
			WeaknessTags: `["集合"]`, ReviewAdvice: "[]"}
		if err := db.Create(&state).Error; err != nil {
			t.Fatal(err)
		}
	}

	groups, err := practice.GetPracticeRecommendations(now)
	if err != nil {
		t.Fatal(err)
	}
	if len(groups) != 5 {
		t.Fatalf("got %d groups", len(groups))
	}
	for _, group := range groups {
		ids := slices.Clone(group.QuestionIDs)
		slices.Sort(ids)
		if group.Count != readyCount || !slices.Equal(ids, readyIDs) {
			t.Fatalf("%s offered %v; want all ready questions %v", group.Key, group.QuestionIDs, readyIDs)
		}
		if _, err := practice.CreateSession(CreateSessionInput{QuestionIDs: group.QuestionIDs}); err != nil {
			t.Fatalf("cannot start %s: %v", group.Key, err)
		}
		if group.Key == "today_review" && (group.TotalCount == nil || *group.TotalCount != readyCount+blockedCount || !slices.Equal(group.QuestionIDs, readyIDs)) {
			t.Fatalf("incorrect due count or order: %+v", group)
		}
	}
	if err := db.Model(&models.Question{}).Where("id IN ?", readyIDs).Update("ocr_status", "failed").Error; err != nil {
		t.Fatal(err)
	}
	groups, err = practice.GetPracticeRecommendations(now)
	if err != nil {
		t.Fatal(err)
	}
	for _, group := range groups {
		if group.Count != 0 || len(group.QuestionIDs) != 0 {
			t.Fatalf("%s offered unavailable questions: %v", group.Key, group.QuestionIDs)
		}
		if group.Key == "today_review" && (group.TotalCount == nil || *group.TotalCount != readyCount+blockedCount) {
			t.Fatalf("unavailable due questions missing from total: %+v", group)
		}
	}
}
