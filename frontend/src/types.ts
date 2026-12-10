export type ApiEnvelope<T> = { data: T };
export type ApiError = { error?: { code?: string; message?: string } | string };

export type OptionItem = { key: string; content: string; sortOrder?: number };

export type QualityStatus = 'ok' | 'needs_review';

export type LearningState = {
  id: number;
  questionId: number;
  masteryLevel: number;
  wrongCount: number;
  correctStreak: number;
  lastPracticedAt?: string | null;
  nextReviewAt?: string | null;
  mistakeReason: string;
  weaknessTags: string[];
  reviewAdvice: string[];
};

export type QuestionItem = {
  id: number;
  stem: string;
  questionType: string;
  correctAnswer?: string | null;
  referenceAnswer?: string;
  referenceAnswerSource?: 'manual' | 'analysis';
  userAnswer?: string | null;
  ocrStatus: string;
  practiceAvailability?: 'ready' | 'recognizing' | 'calibrate' | 'failed';
  analysisStatus: string;
  analysisStale?: boolean;
  imagePath?: string | null;
  sourceType: string;
  rawOcrText?: string | null;
  structureWarnings?: string[];
  structureConfidence?: number | null;
  parseSource?: string;
  qualityStatus?: QualityStatus;
  categoryId?: number | null;
  categoryName?: string | null;
  isFavorited: boolean;
  options: OptionItem[];
  tags?: TagItem[];
  learningState?: LearningState | null;
};

export type CategoryItem = {
  id: number;
  name: string;
  parentId?: number | null;
};

export type TagItem = {
  id: number;
  name: string;
};

export type AnalysisItem = {
  isStale?: boolean;
  id: number;
  questionId: number;
  provider: string;
  answer?: string | null;
  content: {
    answer?: string;
    answerFormat?: string;
    blankAnswers?: string[];
    scoringPoints?: string[];
    rubric?: string[];
    analysis?: string;
    summary?: string;
    knowledgePoints?: string[];
    taxonomySuggestion?: {
      categoryName?: string | null;
      tagNames?: string[];
      confidence?: number | null;
    } | null;
    taxonomySuggestionReason?: string | null;
    steps?: string[];
    optionAnalysis?: Record<string, string>;
    pitfalls?: string[];
    reviewAdvice?: string[];
  };
  createdAt: string;
  sourceQuestionFingerprint?: string;
  generatedAt?: string;
};

export type QuestionNote = {
  id: number; questionId: number; content: string; version: number;
  sourceKind: 'personal' | 'ai'; sourceMessageId?: number;
  sourceLabel?: string; sourceSnapshot?: string; createdAt: string; updatedAt: string;
};

export type HintSession = {
  active: boolean; hints: Array<{ level: number; text: string; nextQuestion: string }>;
  pending?: boolean; error?: string;
};

export type ChatMessage = {
  synthetic?: boolean;
  id: number;
  questionId: number;
  role: 'user' | 'assistant' | 'system';
  message: string;
  attachmentJson?: string | null;
  createdAt: string;
  clientStatus?: 'pending' | 'failed';
  idempotencyKey?: string;
};

export type BatchImportItemResult = {
  fileIndex: number;
  fileName: string;
  questionId?: number;
	status: string;
	processingStage?: string;
	error?: string;
};

export type BatchImportResult = {
  batchId: number;
  total: number;
  questions: BatchImportItemResult[];
};

export type BatchProgress = BatchImportResult & {
  completed: number;
  failed: number;
};

export type JobItem = {
  jobId: string;
  questionId: number;
  type: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  processingStage?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
};

export type CategoryTreeNode = {
  id: number;
  name: string;
  parentId?: number | null;
  questionCount: number;
};
export type NavItem = { key: string; label: string; icon: React.ReactNode; path?: string };
export type PromptAction = { key: string; label: string; prompt: string; icon: React.ReactNode };
export type AgentActionName = 'diagnose_mistake' | 'explain_alternative' | 'hint' | 'suggest_taxonomy' | 'generate_similar_question' | 'grade_subjective_answer' | 'study_review';
export type AgentActionResponse<Result = {
    mistakeReason?: string;
    reasonType?: string;
    evidence?: string[];
    weaknessTags?: string[];
    reviewAdvice?: string[];
    explanation?: string;
    focusPoints?: string[];
    checkQuestion?: string;
    hint?: string;
    nextQuestion?: string;
    hintLevel?: number;
    revealsAnswer?: boolean;
    proposalId?: string;
    sourceQuestionId?: number;
    sourceFingerprint?: string;
    stem?: string;
    questionType?: string;
    options?: OptionItem[];
    answer?: string;
    analysis?: string;
    variationStrategy?: string;
    qualityStatus?: 'ok' | 'needs_review';
    suggestedScore?: number;
    maxScore?: number;
    missingPoints?: string[];
    feedback?: string;
    uncertainties?: string[];
    requiresHumanReview?: boolean;
}> = {
  traceId: string;
  questionId: number;
  action: AgentActionName;
  status: 'completed' | 'needs_input' | 'needs_review' | 'failed';
  result?: Result | null;
  warnings?: string[];
  error?: { code?: string; message?: string };
};

export type StudyReviewPlan = {
  reviewFocus: string;
  evidence: Array<{ source: 'question' | 'attempt' | 'reference_answer' | 'analysis'; quote: string }>;
  reviewSteps: string[];
  selfCheckQuestion: string;
  selfCheckCriteria: string[];
};

export type PracticeSessionListItem = {
  id: number;
  name: string;
  status: 'in_progress' | 'submitted';
  totalCount: number;
  answeredCount?: number;
  correctCount: number;
  gradedCount: number;
  createdAt: string;
};

export type PracticeSessionQDetail = {
  id: number;
  orderIndex: number;
  userAnswer?: string | null;
  isCorrect?: boolean | null;
  status: 'unanswered' | 'answered' | 'skipped' | 'correct' | 'wrong' | 'manual_required' | 'ungraded' | 'needs_review';
  gradingStatus?: 'ungraded' | 'auto_graded' | 'manual_required' | 'llm_suggested' | 'needs_review';
  gradingComment?: string | null;
  question: QuestionBrief;
};

export type QuestionBrief = {
  id: number;
  stem: string;
  questionType: string;
  options: OptionItem[];
};

export type PracticeSessionDetail = {
  id: number;
  name: string;
  status: 'in_progress' | 'submitted';
  totalCount: number;
  correctCount: number;
  createdAt: string;
  questions: PracticeSessionQDetail[];
};

export type PracticeSessionQResult = {
  id: number;
  orderIndex: number;
  userAnswer?: string | null;
  correctAnswer?: string | null;
  previousAnswer?: string | null;
  mistakeReason?: string;
  reviewWarning?: string;
  isCorrect?: boolean | null;
  status: PracticeSessionQDetail['status'];
  score?: number | null;
  maxScore?: number | null;
  gradingStatus?: PracticeSessionQDetail['gradingStatus'];
  gradingComment?: string | null;
  question: QuestionFull;
};

export type QuestionFull = {
  id: number;
  stem: string;
  questionType: string;
  correctAnswer?: string | null;
  options: OptionItem[];
};

export type PracticeSessionResult = {
  id: number;
  name: string;
  status: 'submitted';
  totalCount: number;
  correctCount: number;
  scorePercent: number;
  gradedCount: number;
  createdAt: string;
  questions: PracticeSessionQResult[];
};

export type GradeSuggestion = {
  proposalId: string;
  suggestedScore: number;
  maxScore: number;
  feedback: string;
  missingPoints: string[];
  uncertainties: string[];
  requiresHumanReview: boolean;
};

export type PracticeRecommendationGroup = {
  key: 'today_review' | 'recent_wrong' | 'weak_points' | 'new_questions' | 'mixed_random';
  title: string;
  reason: string;
  questionIds: number[];
  count: number;
  totalCount?: number;
};

export type DetailOption = { key: string; content: string; isCorrect?: boolean; isWrong?: boolean };
export type AnalysisSection = { key: string; title: string; icon: React.ReactNode; body?: React.ReactNode; expanded?: boolean };
