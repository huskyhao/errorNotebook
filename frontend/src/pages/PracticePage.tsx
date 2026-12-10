import React, { useEffect, useRef, useState } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { questionTypeLabel, requestJson } from '../utils';
import type {
  QuestionItem, CategoryTreeNode, BatchProgress,
  PracticeSessionDetail, PracticeSessionResult,
  PracticeRecommendationGroup,
  GradeSuggestion, ChatMessage,
} from '../types';
import { queuedQuestion, uploadImages, watchBatch, watchQuestion } from '../features/import/questionImport';
import TopBar from '../components/TopBar';
import SideNavigation from '../components/SideNavigation';
import MarkdownRenderer from '../components/MarkdownRenderer';
import StudyReview, { reviewMessages } from '../components/StudyReview';
import QuestionNotes from '../components/QuestionNotes';
import UnfinishedPracticeSessions from '../components/UnfinishedPracticeSessions';

type Phase = 'setup' | 'quiz' | 'results';

const PRACTICE_TYPES = new Set([
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'subjective',
  'short_answer',
  'essay',
  'calculation',
]);

function isPracticeQuestion(q: QuestionItem): boolean {
  return PRACTICE_TYPES.has(q.questionType);
}

function isTextQuestion(questionType: string): boolean {
  return ['fill_blank', 'subjective', 'short_answer', 'essay', 'calculation'].includes(questionType);
}

function toggleMultiAnswer(current: string | null | undefined, key: string): string {
  const parts = new Set((current ?? '').split(',').map((x) => x.trim()).filter(Boolean));
  if (parts.has(key)) {
    parts.delete(key);
  } else {
    parts.add(key);
  }
  return Array.from(parts).sort().join(',');
}

function resumeQuestionIndex(questions: PracticeSessionDetail['questions']): number {
  for (const status of ['unanswered', 'skipped']) {
    const index = questions.findIndex(item => item.status === status);
    if (index !== -1) return index;
  }
  return Math.max(0, questions.length - 1);
}

export default function PracticePage() {
  const { sessionId } = useParams<{ sessionId?: string }>();
  const navigate = useNavigate();
  const [phase, setPhase] = useState<Phase>('setup');

  // ---- Setup state ----
  const [allQuestions, setAllQuestions] = useState<QuestionItem[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [categoryTree, setCategoryTree] = useState<CategoryTreeNode[]>([]);
  const [activeCategoryId, setActiveCategoryId] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  const trackers = useRef(new Map<string, AbortController>());
  const listVersion = useRef(0);
  const [error, setError] = useState('');
  const [recommendations, setRecommendations] = useState<PracticeRecommendationGroup[]>([]);
  const [startingRecommendationKey, setStartingRecommendationKey] = useState<string | null>(null);

  // ---- Quiz state ----
  const [session, setSession] = useState<PracticeSessionDetail | null>(null);
  const [quizBusy, setQuizBusy] = useState(false);
  const sessionRequest = useRef<AbortController | null>(null);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [draftAnswers, setDraftAnswers] = useState<Record<number, string>>({});

  // ---- Results state ----
  const [results, setResults] = useState<PracticeSessionResult | null>(null);
  const [gradeSuggestions, setGradeSuggestions] = useState<Record<number, GradeSuggestion>>({});
  const [gradingOrder, setGradingOrder] = useState<number | null>(null);
  const [noteDraft, setNoteDraft] = useState<{ itemId: number; excerpt: ChatMessage | null } | null>(null);

  async function loadQuestions(categoryId: number | null, signal: AbortSignal) {
    const version = ++listVersion.current;
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (categoryId) params.set('categoryId', String(categoryId));
      const qs = params.toString();
      const items = await requestJson<QuestionItem[]>(`/questions${qs ? `?${qs}` : ''}`, { signal });
      if (!signal.aborted && version === listVersion.current) setAllQuestions(items);
    } catch (err) {
      if (!signal.aborted && version === listVersion.current) setError(err instanceof Error ? err.message : '加载题目失败');
    } finally {
      if (!signal.aborted && version === listVersion.current) setLoading(false);
    }
  }

  async function loadCategories() {
    try {
      const resp = await requestJson<{ categories: CategoryTreeNode[] }>('/categories/tree');
      setCategoryTree(resp.categories);
    } catch {
      // taxonomy unavailable
    }
  }

  async function loadRecommendations() {
    try {
      const groups = await requestJson<PracticeRecommendationGroup[]>('/recommendations/practice');
      setRecommendations(groups);
    } catch {
      setRecommendations([]);
    }
  }

  useEffect(() => {
    const active = trackers.current;
    setBatchProgress(null);
    setImporting(false);
    return () => {
      active.forEach(controller => controller.abort());
      active.clear();
    };
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) { void loadCategories(); void loadRecommendations(); }
  }, [sessionId]);

  useEffect(() => {
    if (sessionId) return;
    const controller = new AbortController();
    loadQuestions(activeCategoryId, controller.signal);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCategoryId, sessionId]);

  // Resume session if sessionId is in the URL
  useEffect(() => {
    setSession(null);
    setResults(null);
    setError('');
    setCurrentIndex(0);
    setQuizBusy(false);
    setDraftAnswers({});
    setGradeSuggestions({});
    setGradingOrder(null);
    setNoteDraft(null);
    if (!sessionId) { setPhase('setup'); return; }
    const controller = new AbortController();
    sessionRequest.current = controller;
    const signal = controller.signal;
    async function openSession() {
      try {
        const detail = await requestJson<PracticeSessionDetail>(`/practice-sessions/${sessionId}`, { signal });
        if (signal.aborted) return;
        if (detail.status === 'submitted') {
          const result = await requestJson<PracticeSessionResult>(`/practice-sessions/${sessionId}/results`, { signal });
          if (signal.aborted) return;
          setSession(detail);
          setResults(result);
          setPhase('results');
        } else {
          setSession(detail);
          setCurrentIndex(resumeQuestionIndex(detail.questions));
          setPhase('quiz');
        }
      } catch {
        if (!signal.aborted) setError('加载做题会话失败');
      }
    }
    void openSession();
    return () => controller.abort();
  }, [sessionId]);

  // Filtered questions: all supported practice question types, then apply search
  const practiceQuestions = allQuestions.filter(isPracticeQuestion);
  const filteredQuestions = searchQuery.trim()
    ? practiceQuestions.filter((q) => q.stem.toLowerCase().includes(searchQuery.toLowerCase()))
    : practiceQuestions;

  function toggleQuestion(id: number) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function selectAll() {
    setSelectedIds(new Set(filteredQuestions.filter(q => q.practiceAvailability === 'ready').map(q => q.id)));
  }

  function deselectAll() {
    setSelectedIds(new Set());
  }

  function trackQuestion(id: number, jobId?: string) {
    const key = `question:${id}`;
    if (trackers.current.has(key)) return;
    const controller = new AbortController();
    trackers.current.set(key, controller);
    void watchQuestion(id, jobId, controller.signal, q => {
      setAllQuestions(prev => prev.map(item => item.id === id ? q : item));
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '获取识别进度失败');
    }).finally(() => { if (!controller.signal.aborted) trackers.current.delete(key); });
  }

  // Resume unfinished OCR when returning to the practice list.
  useEffect(() => {
    if (sessionId) return;
    for (const q of allQuestions) {
      if (q.practiceAvailability === 'recognizing') trackQuestion(q.id);
    }
  }, [allQuestions, sessionId]);

  async function handleImport(files: File[]) {
    if (!files.length || trackers.current.has('upload')) return;
    const controller = new AbortController();
    trackers.current.set('upload', controller);
    setImporting(true);
    setError('');
    try {
      const result = await uploadImages(files, controller.signal);
      if (controller.signal.aborted) return;
      const items: { questionId?: number }[] = 'batchId' in result ? result.questions : [result];
      const pending = items.filter(item => item.questionId).map(item => queuedQuestion(item.questionId!));
      ++listVersion.current;
      setLoading(false);
      setAllQuestions(prev => [...pending, ...prev.filter(q => !pending.some(item => q.id === item.id))]);
      pending.forEach(q => trackQuestion(q.id));
      if ('batchId' in result) {
        const batchController = new AbortController();
        const key = `batch:${result.batchId}`;
        trackers.current.set(key, batchController);
        void watchBatch(result, batchController.signal, setBatchProgress).then(batch => {
          if (!batch) return;
          const failed = batch.questions.filter(item => item.status === 'failed');
          if (failed.length) setError(`${failed.length}/${batch.total} 张导入失败 · ${failed.map(item => item.fileName).join('、')}`);
        }).catch(err => {
          if (!batchController.signal.aborted) setError(err instanceof Error ? err.message : '获取批次进度失败');
        }).finally(() => {
          if (!batchController.signal.aborted) {
            trackers.current.delete(key);
            setBatchProgress(prev => prev?.batchId === result.batchId ? null : prev);
          }
        });
      }
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '上传失败');
    } finally {
      if (!controller.signal.aborted) {
        trackers.current.delete('upload');
        setImporting(false);
      }
    }
  }

  async function retryOCR(id: number) {
    const controller = new AbortController();
    const key = `retry:${id}`;
    if (trackers.current.has(key)) return;
    trackers.current.set(key, controller);
    try {
      const job = await requestJson<{ jobId: string }>(`/questions/${id}/ocr/retry`, { method: 'POST', signal: controller.signal });
      if (!controller.signal.aborted) trackQuestion(id, job.jobId);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '重试识别失败');
    } finally {
      if (!controller.signal.aborted) trackers.current.delete(key);
    }
  }

  // ---- Create session ----
  async function handleStartPractice() {
    if (selectedIds.size === 0) return;
    setError('');
    try {
      const detail = await requestJson<PracticeSessionDetail>('/practice-sessions', {
        method: 'POST',
        body: JSON.stringify({ questionIds: Array.from(selectedIds) }),
      });
      navigate(`/practice/${detail.id}`, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建做题会话失败');
    }
  }

  async function handleStartRecommendation(group: PracticeRecommendationGroup) {
    if (group.questionIds.length === 0) return;
    setStartingRecommendationKey(group.key);
    setError('');
    try {
      const detail = await requestJson<PracticeSessionDetail>('/practice-sessions', {
        method: 'POST',
        body: JSON.stringify({ name: group.title, questionIds: group.questionIds }),
      });
      navigate(`/practice/${detail.id}`, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建推荐练习失败');
    } finally {
      setStartingRecommendationKey(null);
    }
  }

  // ---- Quiz actions ----
  async function saveAnswer(sessionId: number, orderIndex: number, value: string | null, signal: AbortSignal) {
    const answer = value?.trim() ? value : null;
    const action = answer === null ? 'skip' : 'answer';
    await requestJson(`/practice-sessions/${sessionId}/${action}`, {
      method: 'POST', signal, body: JSON.stringify({ orderIndex, userAnswer: answer ?? undefined }),
    });
    if (signal.aborted) return;
    setSession(prev => prev?.id === sessionId ? { ...prev, questions: prev.questions.map(q =>
      q.orderIndex === orderIndex ? { ...q, userAnswer: answer, status: answer === null ? 'skipped' : 'answered' } : q) } : prev);
    setDraftAnswers(prev => {
      if (!(orderIndex in prev)) return prev;
      const next = { ...prev };
      delete next[orderIndex];
      return next;
    });
  }

  async function persistAnswer(answer: string | null, advance: boolean) {
    const signal = sessionRequest.current?.signal;
    if (!session || !signal || signal.aborted || quizBusy) return;
    const item = session.questions[currentIndex];
    if (!item) return;
    setQuizBusy(true);
    setError('');
    try {
      await saveAnswer(session.id, item.orderIndex, answer, signal);
      if (signal.aborted) return;
      if (advance && currentIndex < session.questions.length - 1) setCurrentIndex(currentIndex + 1);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : '保存作答失败');
    } finally {
      if (!signal.aborted) setQuizBusy(false);
    }
  }

  function handleSaveDraftAnswer() {
    const item = session?.questions[currentIndex];
    if (item) void persistAnswer(draftAnswers[item.orderIndex] ?? item.userAnswer ?? '', false);
  }

  function goToQuestion(index: number) {
    if (!session) return;
    if (index >= 0 && index < session.questions.length) {
      setCurrentIndex(index);
    }
  }

  async function finishQuiz(action: 'pause' | 'submit') {
    const signal = sessionRequest.current?.signal;
    if (!session || !signal || signal.aborted || quizBusy) return;
    setQuizBusy(true);
    setError('');
    try {
      for (const [index, answer] of Object.entries(draftAnswers)) {
        await saveAnswer(session.id, Number(index), answer, signal);
        if (signal.aborted) return;
      }
      if (action === 'pause') {
        handleReset();
        return;
      }
      const result = await requestJson<PracticeSessionResult>(`/practice-sessions/${session.id}/submit`, {
        method: 'POST', signal,
      });
      if (signal.aborted) return;
      setResults(result);
      setPhase('results');
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : action === 'pause' ? '保存练习失败' : '提交失败');
    } finally {
      if (!signal.aborted) setQuizBusy(false);
    }
  }

  function handleReset() {
    setPhase('setup');
    setSession(null);
    setResults(null);
    setCurrentIndex(0);
    setSelectedIds(new Set());
    navigate('/practice', { replace: true });
  }

  async function requestGradeSuggestion(orderIndex: number) {
    const signal = sessionRequest.current?.signal;
    if (!session || !results || !signal || signal.aborted) return;
    setGradingOrder(orderIndex); setError('');
    try {
      const response = await requestJson<{ result?: GradeSuggestion; status: string }>(`/practice-sessions/${session.id}/questions/${orderIndex}/grade-suggestion`, { method: 'POST', signal, body: JSON.stringify({ params: { maxScore: 10 } }) });
      if (signal.aborted) return;
      if (!response.result) throw new Error('评分建议缺少结构化结果');
      setGradeSuggestions((prev) => ({ ...prev, [orderIndex]: response.result! }));
    } catch (err) { if (!signal.aborted) setError(err instanceof Error ? err.message : '生成评分建议失败'); }
    finally { if (!signal.aborted) setGradingOrder(null); }
  }

  async function confirmGradeSuggestion(orderIndex: number) {
    const signal = sessionRequest.current?.signal;
    if (!session || !signal || signal.aborted) return;
    const suggestion = gradeSuggestions[orderIndex]; if (!suggestion) return;
    try {
      await requestJson(`/practice-sessions/${session.id}/questions/${orderIndex}/grade-suggestion/confirm`, { method: 'POST', signal, body: JSON.stringify({ proposalId: suggestion.proposalId }) });
      if (signal.aborted) return;
      setError('评分建议已由 Go 保存，仍请以人工确认结果为准。');
    } catch (err) { if (!signal.aborted) setError(err instanceof Error ? err.message : '确认评分建议失败'); }
  }

  function renderAnswerInput(currentQ: PracticeSessionDetail['questions'][number]) {
    const q = currentQ.question;
    const questionType = q.questionType;

    if (questionType === 'true_false') {
      return (
        <div className="option-list">
          {[
            { key: 'true', content: '正确' },
            { key: 'false', content: '错误' },
          ].map((opt) => {
            const isSelected = currentQ.userAnswer === opt.key;
            return (
              <button
                key={opt.key}
                className={`option-card is-practice${isSelected ? ' is-selected' : ''}`}
                onClick={() => persistAnswer(opt.key, true)}
              >
                <span className="option-letter">{opt.key === 'true' ? '√' : '×'}</span>
                <span>{opt.content}</span>
              </button>
            );
          })}
        </div>
      );
    }

    if (questionType === 'multiple_choice') {
      const value = draftAnswers[currentQ.orderIndex] ?? currentQ.userAnswer ?? '';
      return (
        <>
          <div className="option-list">
            {q.options.map((opt) => {
              const selected = value.split(',').map((x) => x.trim()).includes(opt.key);
              return (
                <button
                  key={opt.key}
                  className={`option-card is-practice${selected ? ' is-selected' : ''}`}
                  onClick={() => setDraftAnswers((prev) => ({ ...prev, [currentQ.orderIndex]: toggleMultiAnswer(value, opt.key) }))}
                >
                  <span className="option-letter">{opt.key}</span>
                  <span>{opt.content}</span>
                </button>
              );
            })}
          </div>
          <button className="primary-button" type="button" onClick={handleSaveDraftAnswer}>
            保存答案
          </button>
        </>
      );
    }

    if (questionType === 'single_choice') {
      return (
        <div className="option-list">
          {q.options.map((opt) => {
            const isSelected = currentQ.userAnswer === opt.key;
            return (
              <button
                key={opt.key}
                className={`option-card is-practice${isSelected ? ' is-selected' : ''}`}
                onClick={() => persistAnswer(opt.key, true)}
              >
                <span className="option-letter">{opt.key}</span>
                <span>{opt.content}</span>
              </button>
            );
          })}
        </div>
      );
    }

    if (isTextQuestion(questionType)) {
      const value = draftAnswers[currentQ.orderIndex] ?? currentQ.userAnswer ?? '';
      const multiline = questionType !== 'fill_blank';
      return (
        <div className="practice-text-answer">
          {multiline ? (
            <textarea
              value={value}
              onChange={(e) => setDraftAnswers((prev) => ({ ...prev, [currentQ.orderIndex]: e.target.value }))}
              placeholder="输入你的答案"
              rows={6}
            />
          ) : (
            <input
              value={value}
              onChange={(e) => setDraftAnswers((prev) => ({ ...prev, [currentQ.orderIndex]: e.target.value }))}
              placeholder="输入填空答案"
            />
          )}
          <button className="primary-button" type="button" onClick={handleSaveDraftAnswer}>
            保存答案
          </button>
        </div>
      );
    }

    return <div className="empty-state">暂不支持该题型作答</div>;
  }

  // ---- Render: Setup Phase ----
  if (sessionId && (phase === 'setup' || session?.id !== Number(sessionId) || (phase === 'results' && results?.id !== Number(sessionId)))) {
    return <div className="empty-state">{error || '正在加载练习…'}</div>;
  }
  if (!sessionId) {
    return (
      <div className="app-shell">
        <TopBar onImport={handleImport} importing={importing} importProgress={batchProgress} />
        <div className="practice-setup-workspace">
          <SideNavigation />
          <div className="practice-setup-content">
            <div className="practice-setup-header">
              <h1 className="section-title-heading">做题模式</h1>
              <p className="practice-setup-desc">面向当前行动：从错题生成练习，作答后回到单题工作台查看 AI 解析并继续追问。</p>
            </div>

            <UnfinishedPracticeSessions />

            <div className="recommendation-strip">
              {recommendations.map((group) => (
                <button
                  key={group.key}
                  className="recommendation-card"
                  type="button"
                  disabled={group.count === 0 || startingRecommendationKey === group.key}
                  onClick={() => handleStartRecommendation(group)}
                >
                  <span className="recommendation-title">{group.title}</span>
                  <strong>{group.count}</strong>
                  <span className="recommendation-reason">{group.count === 0 ? '暂无可推荐题目' : group.reason}</span>
                </button>
              ))}
              {recommendations.length === 0 ? <div className="empty-state">暂无推荐练习</div> : null}
            </div>

            <div className="practice-setup-toolbar">
              <div className="searchbox" style={{ flex: 1, maxWidth: 360 }}>
                <input
                  placeholder="搜索题目..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
              <div className="chip-row">
                <button
                  className={`chip${!activeCategoryId ? ' is-active' : ''}`}
                  type="button"
                  onClick={() => setActiveCategoryId(null)}
                >
                  全部
                </button>
                {categoryTree.map((cat) => (
                  <button
                    key={cat.id}
                    className={`chip${activeCategoryId === cat.id ? ' is-active' : ''}`}
                    type="button"
                    onClick={() => setActiveCategoryId(cat.id)}
                  >
                    {cat.name} ({cat.questionCount})
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
                <button className="text-button" onClick={selectAll}>全选</button>
                <button className="text-button" onClick={deselectAll}>取消全选</button>
              </div>
            </div>

            <p className="practice-setup-hint">上方推荐优先覆盖今日复习、最近答错和薄弱知识点；手动选择适合临时按学科练习。</p>

            {loading ? (
              <div className="empty-state">正在加载题目...</div>
            ) : filteredQuestions.length === 0 ? (
              <div className="empty-state">暂无可练习题目，请先导入图片或手动创建题目</div>
            ) : (
              <div className="practice-question-grid">
                {filteredQuestions.map((q) => {
                  const isSelected = selectedIds.has(q.id);
                  const calibrationLink = <Link className="text-button" to={`/?questionId=${q.id}&calibrate=1`}>原图对照校准</Link>;
                  if (q.practiceAvailability !== 'ready') {
                    return <article key={q.id} className="practice-select-card"><div>
                      <strong>{q.stem || `导入题目 #${q.id}`}</strong>
                      {q.practiceAvailability === 'recognizing' ? <p role="status">识别中</p> : <>
                        <p>{q.practiceAvailability === 'failed' ? '识别失败' : '题干或选项需校准'}</p>
                        {q.practiceAvailability === 'failed' && (q.imagePath
                          ? <button type="button" className="text-button" onClick={() => retryOCR(q.id)}>重试识别</button>
                          : <span>原图未保存，请重新导入图片。</span>)}
                        {calibrationLink}
                      </>}
                    </div></article>;
                  }
                  const checkCode = q.structureWarnings?.includes('ocr_code_review_recommended');
                  const checkMath = q.structureWarnings?.includes('ocr_math_layout_review_recommended');
                  return (
                    <div key={q.id}>
                    <button
                      className={`practice-select-card${isSelected ? ' is-selected' : ''}`}
                      onClick={() => toggleQuestion(q.id)}
                    >
                      <div className="practice-select-check">
                        <span className={`check-box${isSelected ? ' is-checked' : ''}`}>
                          {isSelected && (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                              <path d="m5 12 4 4 10-10" />
                            </svg>
                          )}
                        </span>
                      </div>
                      <div className="practice-select-body">
                        <div className="practice-select-stem">{q.stem}</div>
                        <div className="practice-select-meta">
                          <span className="tag tag--outline">{questionTypeLabel(q.questionType)}</span>
                          {q.tags?.slice(0, 3).map((tag) => <span className="tag tag--user" key={tag.id}>{tag.name}</span>)}
                          {q.analysisStatus === 'completed' ? (
                            <span className="tag-dot is-success" />
                          ) : q.analysisStatus === 'processing' ? (
                            <span className="tag-dot" />
                          ) : null}
                        </div>
                      </div>
                    </button>
                    {(checkCode || checkMath) && <div className="section-meta">
                      {[checkCode && '请核对代码符号', checkMath && '请核对公式上下标'].filter(Boolean).join('、')} · {calibrationLink}
                    </div>}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="practice-setup-footer">
              <span className="section-meta">已选 {selectedIds.size} 题</span>
              <button
                className="primary-button"
                disabled={selectedIds.size === 0}
                onClick={handleStartPractice}
              >
                开始做题 ({selectedIds.size} 题)
              </button>
            </div>
          </div>
        </div>
        {error ? <div className="global-toast is-error">{error}</div> : null}
      </div>
    );
  }

  // ---- Render: Quiz Phase ----
  if (phase === 'quiz' && session) {
    const currentQ = session.questions[currentIndex];
    const totalCount = session.questions.length;

    return (
      <div className="app-shell">
        <TopBar onImport={handleImport} importing={importing} importProgress={batchProgress} />
        <div className="practice-workspace">
          <SideNavigation />
          <div className="practice-question-area">
            {!currentQ ? (
              <div className="empty-state">
                <p>这份练习中的题目已删除。</p>
                <Link className="text-button" to="/practice">返回做题页</Link>
              </div>
            ) : (
              <div className="practice-question-card">
                <div className="practice-quiz-progress">
                  <div
                    className="practice-quiz-progress-fill"
                    style={{ width: `${((currentIndex + 1) / totalCount) * 100}%` }}
                  />
                </div>
                <div className="practice-question-header">
                  <span className="practice-question-num">
                    第 {currentIndex + 1} / {totalCount} 题
                  </span>
                  <span className="tag tag--outline">{questionTypeLabel(currentQ.question.questionType)}</span>
                  {currentQ.status === 'skipped' && (
                    <span className="tag" style={{ background: 'rgba(226,197,69,0.14)', color: 'var(--color-tertiary)' }}>已跳过</span>
                  )}
                  {currentQ.status === 'answered' && (
                    <span className="tag" style={{ background: 'rgba(119,217,112,0.14)', color: 'var(--color-success)' }}>已作答</span>
                  )}
                  {currentQ.status === 'unanswered' && (
                    <span className="tag tag--outline">未作答</span>
                  )}
                </div>

                <div className="practice-question-stem">
                  <MarkdownRenderer content={currentQ.question.stem} />
                </div>

                <fieldset className="practice-inputs" disabled={quizBusy} aria-label="本次作答">{renderAnswerInput(currentQ)}</fieldset>

                <div className="practice-bottom-bar">
                  <div className="practice-nav-buttons">
                    <button
                      className="outline-button"
                      disabled={quizBusy || currentIndex === 0}
                      onClick={() => goToQuestion(currentIndex - 1)}
                    >
                      上一题
                    </button>
                    <button
                      className="outline-button"
                      disabled={quizBusy}
                      onClick={() => persistAnswer(null, true)}
                    >
                      跳过
                    </button>
                    <button
                      className="outline-button"
                      disabled={quizBusy || currentIndex >= totalCount - 1}
                      onClick={() => goToQuestion(currentIndex + 1)}
                    >
                      下一题
                    </button>
                  </div>
                  <div className="practice-nav-buttons">
                    <button type="button" className="outline-button" disabled={quizBusy} onClick={() => finishQuiz('pause')}>
                      保存并退出
                    </button>
                    <button type="button" className="primary-button" disabled={quizBusy} onClick={() => finishQuiz('submit')}>
                      提交批改
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="question-navigator">
            <div className="navigator-header">题目导航</div>
            <div className="navigator-grid">
              {session.questions.map((q, idx) => {
                let statusClass = '';
                if (idx === currentIndex) statusClass = 'is-current';
                else if (q.status === 'answered') statusClass = 'is-answered';
                else if (q.status === 'skipped') statusClass = 'is-skipped';

                return (
                  <button
                    key={q.orderIndex}
                    className={`navigator-btn ${statusClass}`} disabled={quizBusy}
                    onClick={() => goToQuestion(idx)}
                  >
                    {idx + 1}
                  </button>
                );
              })}
            </div>
            <div className="navigator-legend">
              <div className="legend-item">
                <span className="legend-dot is-answered" /> 已答
              </div>
              <div className="legend-item">
                <span className="legend-dot is-skipped" /> 跳过
              </div>
              <div className="legend-item">
                <span className="legend-dot" /> 未答
              </div>
            </div>
          </div>
        </div>
        {error ? <div className="global-toast is-error">{error}</div> : null}
      </div>
    );
  }

  // ---- Render: Results Phase ----
  if (phase === 'results' && results) {
    return (
      <div className="app-shell">
        <TopBar onImport={handleImport} importing={importing} importProgress={batchProgress} />
        <div className="practice-results-workspace">
          <SideNavigation />
          <div className="practice-results">
            <div className="results-hero">
              <div className="score-ring">
                <svg width="120" height="120" viewBox="0 0 120 120">
                  <circle cx="60" cy="60" r="52" fill="none" stroke="var(--color-border)" strokeWidth="6" />
                  <circle
                    cx="60" cy="60" r="52"
                    fill="none"
                    stroke="var(--color-primary)"
                    strokeWidth="6"
                    strokeLinecap="round"
                    strokeDasharray={`${results.gradedCount ? results.correctCount / results.gradedCount * 327 : 0} 327`}
                    transform="rotate(-90 60 60)"
                  />
                </svg>
                <div className="score-ring-text">
                  <span className="score-ring-pct">{results.gradedCount ? `${Math.round(100 * results.correctCount / results.gradedCount)}%` : '—'}</span>
                </div>
              </div>
              <h2 className="results-heading">
                {results.correctCount} / {results.gradedCount} 正确
              </h2>
              <p className="results-sub">{results.name}</p>
            </div>

            <div className="results-list">
              {results.questions.map((q) => (
                <div
                  key={q.id}
                  className={`result-question-card${q.status === 'wrong' ? ' is-wrong' : ''}${q.isCorrect ? ' is-correct' : ''}${q.status === 'skipped' ? ' is-skipped' : ''}`}
                >
                  <div className="result-question-header">
                    <span className="result-q-num">第 {q.orderIndex + 1} 题</span>
                    <span className="tag tag--outline">{questionTypeLabel(q.question.questionType)}</span>
                    {q.isCorrect ? (
                      <span className="tag" style={{ background: 'rgba(119,217,112,0.14)', color: 'var(--color-success)' }}>正确</span>
                    ) : q.status === 'skipped' ? (
                      <span className="tag" style={{ background: 'rgba(226,197,69,0.14)', color: 'var(--color-tertiary)' }}>已跳过</span>
                    ) : q.status === 'needs_review' ? (
                      <span className="tag tag--review">待核对</span>
                    ) : q.isCorrect == null ? (
                      <span className="tag" style={{ background: 'rgba(122,162,247,0.14)', color: 'var(--color-primary)' }}>待批改</span>
                    ) : (
                      <span className="tag" style={{ background: 'rgba(240,123,123,0.14)', color: '#f07b7b' }}>错误</span>
                    )}
                  </div>
                  <div className="result-stem">
                    <MarkdownRenderer content={q.question.stem} />
                  </div>
                  <div className="result-answers">
                    {q.userAnswer && (
                      <div className={`result-answer-row${q.isCorrect === false ? ' is-wrong' : ''}`}>
                        <span className="result-answer-label">本次作答</span>
                        <strong>{q.userAnswer}</strong>
                      </div>
                    )}
                    {(!q.isCorrect || q.status === 'skipped') && q.correctAnswer && (
                      <div className="result-answer-row is-correct-answer">
                        <span className="result-answer-label">正确答案：</span>
                        <strong>{q.correctAnswer}</strong>
                      </div>
                    )}
                    {q.status === 'skipped' && !q.userAnswer && (
                      <div className="result-answer-row is-skipped-answer">
                        <span className="result-answer-label">未作答</span>
                      </div>
                    )}
                    {q.gradingComment && (
                      <div className="result-answer-row">
                        <span className="result-answer-label">{q.gradingComment}</span>
                      </div>
                    )}
                    {q.previousAnswer && <div className="result-answer-row"><span>上次作答</span><strong>{q.previousAnswer}</strong></div>}
                    {q.mistakeReason && <div className="result-answer-row"><span>已有错因</span><span>{q.mistakeReason}</span></div>}
                  </div>
                  {q.reviewWarning ? <p className="structure-warning-panel">{reviewMessages[q.reviewWarning]}</p> : q.userAnswer ? (
                    <StudyReview key={q.id} question={{ id: q.question.id, userAnswer: q.userAnswer }} practiceSessionQuestionId={q.id}
                      hidden={false} onSaveExcerpt={excerpt => setNoteDraft({ itemId: q.id, excerpt })} />
                  ) : null}
                  {noteDraft?.itemId === q.id && <QuestionNotes key={q.id} questionId={q.question.id} excerpt={noteDraft.excerpt}
                    onExcerptUsed={() => setNoteDraft({ itemId: q.id, excerpt: null })} />}
                  <div className="result-question-actions">
                    <Link className="text-button" to={`/?questionId=${q.question.id}`}>查看 AI 解析与追问</Link>
                    {['subjective', 'short_answer', 'essay', 'calculation'].includes(q.question.questionType) && q.userAnswer ? (
                      <>
                        <button className="text-button" type="button" onClick={() => requestGradeSuggestion(q.orderIndex)} disabled={gradingOrder === q.orderIndex}>{gradingOrder === q.orderIndex ? '评分中...' : '生成 AI 建议分数'}</button>
                        {gradeSuggestions[q.orderIndex] ? (
                          <div className="grading-suggestion" aria-label="AI 建议分数">
                            <strong>AI 建议：{gradeSuggestions[q.orderIndex].suggestedScore}/{gradeSuggestions[q.orderIndex].maxScore}</strong>
                            <span>{gradeSuggestions[q.orderIndex].feedback}</span>
                            <span>缺失要点：{gradeSuggestions[q.orderIndex].missingPoints.join('；') || '—'}</span>
                            <span>不确定项：{gradeSuggestions[q.orderIndex].uncertainties.join('；') || '—'}</span>
                            <button className="text-button is-highlight" type="button" onClick={() => confirmGradeSuggestion(q.orderIndex)}>人工确认采用</button>
                          </div>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>

            <div className="results-actions">
              <Link to="/" className="action-button outline-button">返回工作台</Link>
              <button className="action-button primary-button" onClick={handleReset}>再来一次</button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return null;
}
