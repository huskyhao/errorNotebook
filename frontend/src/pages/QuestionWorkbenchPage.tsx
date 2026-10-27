import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { requestJson, buildConversation } from '../utils';
import type { QuestionItem, AnalysisItem, ChatMessage, TagItem, CategoryTreeNode, BatchImportResult, BatchProgress, JobItem, OptionItem, LearningState, AgentActionName, AgentActionResponse } from '../types';
import TopBar from '../components/TopBar';
import SideNavigation from '../components/SideNavigation';
import QuestionSidebar from '../components/QuestionSidebar';
import ReasoningCenter from '../components/ReasoningCenter';
import DetailPanel from '../components/DetailPanel';
import ResizableDivider from '../components/ResizableDivider';
import ConfirmDialog from '../components/ConfirmDialog';
import QuestionNotes from '../components/QuestionNotes';
import type { HintSession } from '../types';

const SIDEBAR_MIN = 320;
const SIDEBAR_MAX = 500;
const SIDEBAR_DEFAULT = 300;
const DETAIL_MIN = 450;
const DETAIL_MAX = 700;
const DETAIL_DEFAULT = 420;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function waitWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      window.clearTimeout(timer);
      reject(new DOMException('aborted', 'AbortError'));
    }, { once: true });
  });
}

function normalizeDraftOptions(options: OptionItem[]): OptionItem[] {
  const byKey = new Map<string, OptionItem>();
  for (const option of options) {
    const key = option.key.trim().toUpperCase();
    const content = option.content.trim();
    if (!key && !content) continue;
    byKey.set(key || String.fromCharCode(65 + byKey.size), {
      key: key || String.fromCharCode(65 + byKey.size),
      content,
    });
  }
  return Array.from(byKey.values()).map((option, index) => ({
    ...option,
    sortOrder: index + 1,
  }));
}

export default function QuestionWorkbenchPage() {
  const [searchParams] = useSearchParams();
  const routeQuestionId = Number(searchParams.get('questionId') ?? 0) || null;
  const [questions, setQuestions] = useState<QuestionItem[]>([]);
  const [selectedQuestion, setSelectedQuestion] = useState<QuestionItem | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisItem | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [reply, setReply] = useState('');
  const [chatAttachments, setChatAttachments] = useState<File[]>([]);
  const [sendingMessage, setSendingMessage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [hintSessions, setHintSessions] = useState<Record<number, HintSession>>({});
  const hintSessionsRef = useRef<Record<number, HintSession>>({});
  const hintRequests = useRef(new Map<number, symbol>());
  const [notesOpen, setNotesOpen] = useState(false);
  const [noteExcerpt, setNoteExcerpt] = useState<ChatMessage | null>(null);
  const detailLoadVersion = useRef(0);
  const saveLock = useRef(false);
  const [draftStem, setDraftStem] = useState('');
  const [draftAnswer, setDraftAnswer] = useState('');
  const [draftQuestionType, setDraftQuestionType] = useState('subjective');
  const [draftOptions, setDraftOptions] = useState<OptionItem[]>([]);
  const [generatingLearning, setGeneratingLearning] = useState(false);
  const [agentActionPending, setAgentActionPending] = useState(false);
  const [activeProposalId, setActiveProposalId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);
  const [categoryDeleteTarget, setCategoryDeleteTarget] = useState<CategoryTreeNode | null>(null);
  const [deletingCategoryId, setDeletingCategoryId] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [detailOpen, setDetailOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT);
  const [detailWidth, setDetailWidth] = useState(DETAIL_DEFAULT);
  const [isResizing, setIsResizing] = useState(false);
  const [practiceMode, setPracticeMode] = useState<Record<number, boolean>>({});
  const [selectedOptions, setSelectedOptions] = useState<Record<number, string>>({});
  const [submittingAnswer, setSubmittingAnswer] = useState(false);
  const [reanalyzing, setReanalyzing] = useState(false);
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);

  const [categoryTree, setCategoryTree] = useState<CategoryTreeNode[]>([]);
  const [uncategorizedCount, setUncategorizedCount] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [allTags, setAllTags] = useState<TagItem[]>([]);
  const [tagFilter, setTagFilter] = useState<number | null>(null);
  const [favoritedFilter, setFavoritedFilter] = useState(false);
  const [reviewFilter, setReviewFilter] = useState(false);
  const initialLoadDone = useRef(false);
  const taxonomyLoadVersion = useRef(0);
  const selectedQuestionIdRef = useRef<number | null>(null);
  const lifecyclePollRef = useRef<{ key: string; controller: AbortController } | null>(null);

  useEffect(() => {
    selectedQuestionIdRef.current = selectedQuestion?.id ?? null;
    setEditing(false); setNotesOpen(false); setNoteExcerpt(null);
  }, [selectedQuestion?.id]);

  useEffect(() => {
    const previousQuestionId = selectedQuestion?.id ?? null;
    return () => {
      const active = lifecyclePollRef.current;
      if (active && (active.key.startsWith(`batch:`) || active.key.startsWith(`question:${previousQuestionId}:`))) {
        active.controller.abort();
        lifecyclePollRef.current = null;
        if (active.key.startsWith('batch:')) setBatchProgress(null);
      }
    };
  }, [selectedQuestion?.id]);

  function stopLifecyclePolling() {
    lifecyclePollRef.current?.controller.abort();
    lifecyclePollRef.current = null;
    setBatchProgress(null);
  }

  function mergePolledQuestion(question: QuestionItem) {
    if (selectedQuestionIdRef.current !== question.id) return;
    setSelectedQuestion((prev) => (prev?.id === question.id ? { ...prev, ...question } : question));
    setQuestions((prev) => prev.map((item) => (item.id === question.id ? { ...item, ...question } : item)));
    setDraftStem(question.stem);
    setDraftAnswer(question.correctAnswer ?? '');
    setDraftQuestionType(question.questionType);
    setDraftOptions([...(question.options ?? [])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)));
  }

  async function pollQuestionLifecycle(questionId: number, jobId: string) {
    const key = `question:${questionId}:${jobId}`;
    if (lifecyclePollRef.current?.key === key) return;
    stopLifecyclePolling();
    const controller = new AbortController();
    lifecyclePollRef.current = { key, controller };
    const startedAt = Date.now();
    const maxWaitMs = 5 * 60 * 1000;
    let delayMs = 1200;
    let networkFailures = 0;
    try {
      while (!controller.signal.aborted && Date.now() - startedAt < maxWaitMs) {
        try {
          const q = await requestJson<QuestionItem>(`/questions/${questionId}`, { signal: controller.signal });
          networkFailures = 0;
          if (selectedQuestionIdRef.current !== questionId) return;
          mergePolledQuestion(q);
          if (q.analysisStale && q.analysisStatus === 'pending') {
            const job = await requestJson<JobItem>(`/jobs/${jobId}`, { signal: controller.signal }).catch(() => null);
            if (job && ['completed', 'needs_review', 'failed'].includes(job.status)) return;
          }
          if (q.ocrStatus === 'needs_review' && !q.stem.trim()) {
            setError('题干待校准');
            return;
          }
          if (q.analysisStatus === 'completed' || q.analysisStatus === 'needs_review') {
            const [analysisResult, messages] = await Promise.all([
              requestJson<AnalysisItem>(`/questions/${questionId}/analysis`, { signal: controller.signal }).catch(() => null),
              requestJson<ChatMessage[]>(`/questions/${questionId}/chat`, { signal: controller.signal }).catch(() => []),
            ]);
            if (selectedQuestionIdRef.current !== questionId) return;
            setAnalysis(analysisResult);
            setChatMessages(messages.length > 0 ? messages : buildConversation(q, analysisResult));
            return;
          }
          if (q.ocrStatus === 'failed' || q.analysisStatus === 'failed') {
            const job = await requestJson<JobItem>(`/jobs/${jobId}`, { signal: controller.signal }).catch(() => null);
            const fallback = q.ocrStatus === 'failed' ? '识别失败，请重试或校准' : '解析失败，请重试';
            setError(job?.errorMessage ? `${fallback}：${job.errorMessage}` : fallback);
            return;
          }
          await waitWithAbort(delayMs, controller.signal);
          delayMs = 1200;
        } catch (err) {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return;
          networkFailures += 1;
          if (networkFailures >= 6) {
            setError('获取进度失败，请重试');
            return;
          }
          await waitWithAbort(Math.min(8000, delayMs * 2), controller.signal);
          delayMs = Math.min(8000, delayMs * 2);
        }
      }
      if (!controller.signal.aborted) setError('解析超时，请重试');
    } finally {
      if (lifecyclePollRef.current?.key === key) lifecyclePollRef.current = null;
    }
  }

  function buildFilterQuery(): string {
    const params = new URLSearchParams();
    if (tagFilter) params.set('tagIds', String(tagFilter));
    if (favoritedFilter) params.set('isFavorited', 'true');
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  }

  async function loadQuestions() {
    setLoading(true);
    setError('');
    try {
      const qs = buildFilterQuery();
      const items = await requestJson<QuestionItem[]>(`/questions${qs}`);
      setQuestions(items);
      const routedQuestion = routeQuestionId ? items.find((item) => item.id === routeQuestionId) : null;
      if (routedQuestion) {
        setSelectedQuestion(routedQuestion);
      } else if (selectedQuestion && !items.some((item) => item.id === selectedQuestion.id)) {
        // A refresh or filter change must not silently open the first question.
        // Keep the workbench empty until the user explicitly selects one.
        setSelectedQuestion(null);
        setAnalysis(null);
        setChatMessages([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败');
      setQuestions([]);
      setSelectedQuestion(null);
    } finally {
      setLoading(false);
    }
  }

  async function loadQuestionDetail(questionId: number) {
    const version = ++detailLoadVersion.current;
    selectedQuestionIdRef.current = questionId;
    const detail = await requestJson<QuestionItem>(`/questions/${questionId}`);
    if (version !== detailLoadVersion.current || selectedQuestionIdRef.current !== questionId) return;
    setSelectedQuestion(detail);
    setDraftStem(detail.stem);
    setDraftAnswer(detail.correctAnswer ?? '');
    setDraftQuestionType(detail.questionType);
    setDraftOptions([...(detail.options ?? [])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)));
    const [analysisResult, messages] = await Promise.all([
      requestJson<AnalysisItem>(`/questions/${questionId}/analysis`).catch(() => null),
      requestJson<ChatMessage[]>(`/questions/${questionId}/chat`).catch(() => []),
    ]);
    if (version !== detailLoadVersion.current || selectedQuestionIdRef.current !== questionId) return;
    setAnalysis(analysisResult);
    setChatMessages(messages.length > 0 ? messages : buildConversation(detail, analysisResult));
  }

  async function loadTaxonomy() {
    const loadVersion = ++taxonomyLoadVersion.current;
    try {
      const resp = await requestJson<{ categories: CategoryTreeNode[]; uncategorized: number }>('/categories/tree');
      if (loadVersion !== taxonomyLoadVersion.current) return;
      setCategoryTree(resp.categories);
      setUncategorizedCount(resp.uncategorized);
      const total = resp.categories.reduce((sum, c) => sum + c.questionCount, 0) + resp.uncategorized;
      setTotalCount(total);
    } catch {
      // taxonomy unavailable
    }
    try {
      const tags = await requestJson<TagItem[]>('/tags');
      if (loadVersion !== taxonomyLoadVersion.current) return;
      setAllTags(tags);
    } catch {
      // taxonomy unavailable
    }
  }

  useEffect(() => {
    loadQuestions().catch(() => null);
    loadTaxonomy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reload when taxonomy filters change (skip initial mount)
  useEffect(() => {
    if (!initialLoadDone.current) {
      initialLoadDone.current = true;
      return;
    }
    loadQuestions().catch(() => null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tagFilter, favoritedFilter]);

  useEffect(() => {
    if (!selectedQuestion) return;
    setChatAttachments([]);
    if (lifecyclePollRef.current?.key.startsWith(`question:${selectedQuestion.id}:`)) return;
    loadQuestionDetail(selectedQuestion.id).catch((err) => setError(err instanceof Error ? err.message : '加载详情失败'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedQuestion?.id]);

  useEffect(() => {
    if (!routeQuestionId || selectedQuestion?.id === routeQuestionId) return;
    loadQuestionDetail(routeQuestionId).catch((err) => setError(err instanceof Error ? err.message : '加载详情失败'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeQuestionId]);

  async function uploadImages<T>(path: string, formData: FormData): Promise<T> {
    setImporting(true);
    try {
      return await requestJson<T>(path, { method: 'POST', body: formData });
    } finally {
      // The upload button owns only the HTTP upload, not OCR or analysis.
      setImporting(false);
    }
  }

  async function handleImport(files: File[]) {
    if (!files.length) return;
    stopLifecyclePolling();
    setAnalysis(null);
    setChatMessages([]);
    setError('');
    try {
      const formData = new FormData();
      formData.append('sourceType', 'image');
      if (files.length === 1) {
        formData.append('file', files[0]);
        const result = await uploadImages<{ jobId: string; questionId: number; status: string }>('/questions/import', formData);
        const placeholder: QuestionItem = {
          id: result.questionId, stem: '', questionType: 'subjective',
          ocrStatus: result.status || 'queued', analysisStatus: 'queued',
          sourceType: 'image', isFavorited: false, options: [], qualityStatus: 'needs_review',
        };
        // The first poll can resolve before React's selection effect runs.
        selectedQuestionIdRef.current = placeholder.id;
        setSelectedQuestion(placeholder);
        setQuestions((prev) => [placeholder, ...prev.filter((item) => item.id !== placeholder.id)]);
        void pollQuestionLifecycle(result.questionId, result.jobId);
      } else {
        files.forEach((file) => formData.append('files', file));
        const result = await uploadImages<BatchImportResult>('/questions/batch-import', formData);
        void pollBatchLifecycle(result);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '上传失败');
    }
  }

  async function pollBatchLifecycle(result: BatchImportResult) {
    const batchKey = `batch:${result.batchId}`;
    const controller = new AbortController();
    lifecyclePollRef.current = { key: batchKey, controller };
    setBatchProgress({ ...result, completed: 0, failed: 0 });
    let delayMs = 1500;
    let failures = 0;
    const startedAt = Date.now();
    try {
      while (!controller.signal.aborted && Date.now() - startedAt < 5 * 60 * 1000) {
        try {
          const batch = await requestJson<BatchImportResult>(`/batch-imports/${result.batchId}`, { signal: controller.signal });
          if (controller.signal.aborted) return;
          failures = 0;
          const completed = batch.questions.filter((q) => ['completed', 'needs_review'].includes(q.status)).length;
          const failed = batch.questions.filter((q) => q.status === 'failed').length;
          setBatchProgress({ ...batch, completed: completed + failed, failed });
          if (completed + failed === batch.total) {
            lifecyclePollRef.current = null;
            setBatchProgress(null);
            await loadQuestions();
            const firstSuccess = batch.questions.find((q) => ['completed', 'needs_review'].includes(q.status));
            if (firstSuccess?.questionId) await loadQuestionDetail(firstSuccess.questionId);
            if (failed > 0) setError(`${failed}/${batch.total} 张导入失败`);
            return;
          }
          await waitWithAbort(delayMs, controller.signal);
          delayMs = 1500;
        } catch {
          if (controller.signal.aborted) return;
          failures += 1;
          if (failures >= 6) {
            setError('获取进度失败，请重试');
            return;
          }
          await waitWithAbort(delayMs, controller.signal);
          delayMs = Math.min(8000, delayMs * 2);
        }
      }
      if (!controller.signal.aborted) setError('批量处理超时');
    } catch {
      // Cancellation also rejects the backoff wait.
    } finally {
      if (lifecyclePollRef.current?.key === batchKey) {
        lifecyclePollRef.current = null;
        setBatchProgress(null);
      }
    }
  }

  async function handleSendMessage(messageOverride?: string, attachmentsOverride?: File[], idempotencyKeyOverride?: string) {
    if (!selectedQuestion) return;
    const message = (messageOverride ?? reply).trim();
    const filesToSend = attachmentsOverride ?? chatAttachments;
    if (!message && filesToSend.length === 0) return;
    const questionId = selectedQuestion.id;
    const createdAt = new Date().toISOString();
    const idempotencyKey = idempotencyKeyOverride ?? `chat-${questionId}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const attachmentNames = filesToSend.map((file) => file.name);
    const localUserMessage: ChatMessage = {
      id: -Date.now(),
      questionId,
      role: 'user',
      message: attachmentNames.length > 0 ? `${message || '追问附图'}\n[附图] ${attachmentNames.join('、')}` : message,
      createdAt,
      clientStatus: 'pending',
      idempotencyKey,
    };
    const pendingAssistantMessage: ChatMessage = {
      id: localUserMessage.id - 1,
      questionId,
      role: 'assistant',
      message: '正在思考...',
      createdAt,
      clientStatus: 'pending',
    };

    setReply('');
    setChatAttachments([]);
    setError('');
    setSendingMessage(true);
    setChatMessages((prev) => [...prev, localUserMessage, pendingAssistantMessage]);
    try {
      const request =
        filesToSend.length > 0
          ? (() => {
              const formData = new FormData();
              formData.append('message', message);
              formData.append('idempotencyKey', idempotencyKey);
              filesToSend.forEach((file) => formData.append('attachments', file));
              return { method: 'POST', body: formData };
            })()
          : { method: 'POST', body: JSON.stringify({ message, idempotencyKey }) };
      const messages = await requestJson<ChatMessage[]>(`/questions/${questionId}/chat`, request);
      if (selectedQuestionIdRef.current === questionId) {
        setChatMessages(messages);
      }
    } catch (err) {
      if (selectedQuestionIdRef.current === questionId) {
        setChatMessages((prev) =>
          prev
            .filter((item) => item.id !== pendingAssistantMessage.id)
            .map((item) =>
              item.id === localUserMessage.id
                ? { ...item, clientStatus: 'failed' }
                : item,
            ),
        );
      }
      setError(err instanceof Error ? err.message : '发送失败');
      setChatAttachments(filesToSend);
    } finally {
      setSendingMessage(false);
    }
  }

  function handleAddChatAttachments(files: File[]) {
    const imageFiles = files.filter((file) => file.type.startsWith('image/'));
    if (imageFiles.length !== files.length) {
      setError('追问附件只支持图片');
    }
    if (imageFiles.length === 0) return;
    setChatAttachments((prev) => [...prev, ...imageFiles].slice(0, 4));
  }

  function handleRetryMessage(message: ChatMessage) {
    const text = message.message.replace(/\n\[附图\].*$/s, '').trim();
    setError('');
    void handleSendMessage(text, [], message.idempotencyKey);
  }

  function handleRemoveChatAttachment(index: number) {
    setChatAttachments((prev) => prev.filter((_, idx) => idx !== index));
  }

  async function handleReanalyze() {
    if (!selectedQuestion) return;
    stopLifecyclePolling();
    setReanalyzing(true);
    setError('');
    try {
      const queued = await requestJson<{ jobId: string; questionId: number; status: string }>(
        `/questions/${selectedQuestion.id}/analyze`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      await pollQuestionLifecycle(selectedQuestion.id, queued.jobId);
    } catch (err) {
      setError(err instanceof Error ? err.message : '解析失败');
    } finally {
      setReanalyzing(false);
    }
  }

  async function handleRetryOCR() {
    if (!selectedQuestion) return;
    setError('');
    try {
      const questionId = selectedQuestion.id;
      const retry = await requestJson<{ jobId: string }>(`/questions/${questionId}/ocr/retry`, { method: 'POST', body: JSON.stringify({}) });
      await loadQuestionDetail(questionId);
      await loadQuestions();
      await pollQuestionLifecycle(questionId, retry.jobId);
    } catch (err) {
      setError(err instanceof Error ? err.message : '重试识别失败');
    }
  }

  async function handleSaveQuestion() {
    if (!selectedQuestion || saveLock.current) return;
    saveLock.current = true;
    const questionId = selectedQuestion.id;
    setSaving(true);
    setError('');
    try {
      await requestJson<QuestionItem>(`/questions/${questionId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          stem: draftStem,
          questionType: draftQuestionType,
          correctAnswer: draftAnswer,
          options: normalizeDraftOptions(draftOptions),
        }),
      });
      hintRequests.current.delete(questionId);
      updateHintSession(questionId, { active: false, hints: [] });
      if (selectedQuestionIdRef.current === questionId) await loadQuestionDetail(questionId);
      await loadQuestions();
      if (selectedQuestionIdRef.current === questionId) setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  }

  function updateHintSession(questionId: number, session: HintSession) {
    hintSessionsRef.current = { ...hintSessionsRef.current, [questionId]: session };
    setHintSessions(hintSessionsRef.current);
  }

  async function handleHint() {
    if (!selectedQuestion) return;
    const questionId = selectedQuestion.id;
    const previous = hintSessionsRef.current[questionId] ?? { active: false, hints: [] };
    setEditing(false); setNotesOpen(false);
    if (hintRequests.current.has(questionId) || previous.hints.length >= 3) {
      updateHintSession(questionId, { ...previous, active: true }); return;
    }
    const level = previous.hints.length + 1;
    const token = Symbol(); hintRequests.current.set(questionId, token);
    updateHintSession(questionId, { ...previous, active: true, pending: true, error: '' });
    try {
      const response = await requestJson<AgentActionResponse>(`/questions/${questionId}/agent-actions`, {
        method: 'POST', body: JSON.stringify({ action: 'hint', params: { hintLevel: level, previousHints: previous.hints.map(hint => hint.text) } }),
      });
      if (hintRequests.current.get(questionId) !== token) return;
      const result = response.result;
      if (response.status !== 'completed' || !result?.hint?.trim() || !result.nextQuestion?.trim() || result.hintLevel !== level || result.revealsAnswer !== false) {
        throw new Error(response.error?.message ?? '提示未通过校验，请重试当前级别');
      }
      updateHintSession(questionId, { ...hintSessionsRef.current[questionId], hints: [...previous.hints, { level, text: result.hint, nextQuestion: result.nextQuestion }], pending: false, error: '' });
    } catch (err) {
      if (hintRequests.current.get(questionId) === token) updateHintSession(questionId, { ...hintSessionsRef.current[questionId], pending: false, error: err instanceof Error ? err.message : '提示失败，请重试' });
    } finally { if (hintRequests.current.get(questionId) === token) hintRequests.current.delete(questionId); }
  }

  function revealAnalysis() {
    if (!selectedQuestion) return;
    const questionId = selectedQuestion.id;
    updateHintSession(questionId, { ...(hintSessionsRef.current[questionId] ?? { hints: [] }), active: false });
    setPracticeMode(prev => ({ ...prev, [questionId]: false }));
  }

  async function handleGenerateLearningState() {
    if (!selectedQuestion) return;
    setGeneratingLearning(true);
    setError('');
    try {
      const state = await requestJson<LearningState>(`/questions/${selectedQuestion.id}/learning-state/generate`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setSelectedQuestion((prev) => (prev ? { ...prev, learningState: state } : prev));
      await loadQuestions();
    } catch (err) {
      setError(err instanceof Error ? err.message : '错因归纳失败');
    } finally {
      setGeneratingLearning(false);
    }
  }

  async function handleAgentAction(action: AgentActionName, params: Record<string, unknown> = {}) {
    if (!selectedQuestion) return;
    if (action === 'hint') { await handleHint(); return; }
    const questionId = selectedQuestion.id;
    setError('');
    setAgentActionPending(true);
    try {
      const result = await requestJson<AgentActionResponse>(`/questions/${selectedQuestion.id}/agent-actions`, {
        method: 'POST',
        body: JSON.stringify({ action, params }),
      });
      if (!['completed', 'needs_review'].includes(result.status) || !result.result) {
        setError(result.error?.message ?? '该动作需要补充信息或人工复核');
        return;
      }
      const data = result.result;
      if (selectedQuestionIdRef.current !== questionId) return;
      if (data.proposalId) setActiveProposalId(data.proposalId);
      const content = data.stem
        ? `相似题候选（${data.qualityStatus === 'needs_review' ? '待复核' : '待确认'}）\n\n${data.stem}\n\n答案：${data.answer ?? '待复核'}\n解析：${data.analysis ?? ''}\n变化策略：${data.variationStrategy ?? ''}`
        : data.suggestedScore !== undefined
          ? `AI 建议分数：${data.suggestedScore}/${data.maxScore}\n\n${data.feedback ?? ''}\n缺失要点：${data.missingPoints?.join('；') ?? '—'}\n不确定项：${data.uncertainties?.join('；') ?? '—'}`
          : data.explanation
        ? `${data.explanation}\n\n${data.focusPoints?.join('；') ?? ''}\n${data.checkQuestion ?? ''}`
        : data.hint
          ? `第 ${data.hintLevel ?? 1} 级提示：${data.hint}\n\n${data.nextQuestion ?? ''}`
          : `${data.mistakeReason ?? ''}\n\n复习建议：${data.reviewAdvice?.join('；') ?? ''}`;
      setChatMessages((prev) => [...prev, { id: -Date.now(), questionId: selectedQuestion.id, role: 'assistant', message: content, createdAt: new Date().toISOString() }]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Agent 动作失败');
    } finally {
      setAgentActionPending(false);
    }
  }

  async function handleConfirmProposal() {
    if (!selectedQuestion || !activeProposalId) return;
    try {
      const created = await requestJson<QuestionItem>(`/questions/${selectedQuestion.id}/ai-proposals/${activeProposalId}/confirm`, { method: 'POST', body: JSON.stringify({}) });
      setActiveProposalId(null);
      setChatMessages((prev) => [...prev, { id: -Date.now(), questionId: selectedQuestion.id, role: 'assistant', message: `已确认创建相似题：题目 #${created.id}`, createdAt: new Date().toISOString() }]);
      await loadQuestions();
    } catch (err) { setError(err instanceof Error ? err.message : '确认候选失败'); }
  }

  async function handleRejectProposal() {
    if (!selectedQuestion || !activeProposalId) return;
    try { await requestJson(`/questions/${selectedQuestion.id}/ai-proposals/${activeProposalId}/reject`, { method: 'POST', body: JSON.stringify({}) }); setActiveProposalId(null); }
    catch (err) { setError(err instanceof Error ? err.message : '放弃候选失败'); }
  }

  async function handleSelectOption(optionKey: string) {
    if (!selectedQuestion) return;
    const questionId = selectedQuestion.id;
    const nextAnswer = selectedQuestion.questionType === 'multiple_choice'
      ? (() => {
          const current = new Set((selectedOptions[questionId] ?? '').split(',').map((item) => item.trim()).filter(Boolean));
          if (current.has(optionKey)) current.delete(optionKey); else current.add(optionKey);
          return Array.from(current).sort().join(',');
        })()
      : optionKey;
    setSelectedOptions((prev) => ({ ...prev, [questionId]: nextAnswer }));
    if (!nextAnswer) return;
    setSubmittingAnswer(true);
    try {
      const updated = await requestJson<QuestionItem>(`/questions/${questionId}/answer`, {
        method: 'POST',
        body: JSON.stringify({ userAnswer: nextAnswer }),
      });
      setSelectedQuestion(updated);
      setQuestions((prev) => prev.map((item) => item.id === questionId ? updated : item));
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交答案失败');
    } finally {
      setSubmittingAnswer(false);
    }
    setPracticeMode((prev) => {
      const next = { ...prev };
      delete next[questionId];
      return next;
    });
  }

  async function handleSubmitTextAnswer(answer: string) {
    if (!selectedQuestion || !answer.trim()) return;
    const questionId = selectedQuestion.id;
    setSubmittingAnswer(true);
    setError('');
    try {
      const updated = await requestJson<QuestionItem>(`/questions/${questionId}/answer`, {
        method: 'POST',
        body: JSON.stringify({ userAnswer: answer.trim() }),
      });
      setSelectedQuestion(updated);
      setQuestions((prev) => prev.map((item) => item.id === questionId ? updated : item));
      setSelectedOptions((prev) => ({ ...prev, [questionId]: answer.trim() }));
      setPracticeMode((prev) => {
        const next = { ...prev };
        delete next[questionId];
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交答案失败');
    } finally {
      setSubmittingAnswer(false);
    }
  }

  async function handleDeleteQuestion() {
    if (!deleteConfirmId) return;
    setDeletingId(deleteConfirmId);
    setDeleteConfirmId(null);
    setError('');
    try {
      await requestJson<null>(`/questions/${deleteConfirmId}`, { method: 'DELETE' });
      setDeletingId(null);
      if (selectedQuestion?.id === deleteConfirmId) {
        setSelectedQuestion(null);
        setAnalysis(null);
        setChatMessages([]);
      }
      await loadQuestions();
    } catch (err) {
      setDeletingId(null);
      setError(err instanceof Error ? err.message : '删除失败');
    }
  }

  async function handleDeleteCategory() {
    if (!categoryDeleteTarget) return;
    const categoryId = categoryDeleteTarget.id;
    setDeletingCategoryId(categoryId);
    setError('');
    try {
      await requestJson<null>(`/categories/${categoryId}`, { method: 'DELETE' });
      setQuestions((prev) =>
        prev.map((item) => (item.categoryId === categoryId ? { ...item, categoryId: null, categoryName: null } : item)),
      );
      if (selectedQuestion?.categoryId === categoryId) {
        setSelectedQuestion((prev) => (prev ? { ...prev, categoryId: null, categoryName: null } : prev));
      }
      setCategoryDeleteTarget(null);
      await loadTaxonomy();
      await loadQuestions();
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除分类失败');
    } finally {
      setDeletingCategoryId(null);
    }
  }

  async function handleToggleFavorite(questionId: number) {
    const question = questions.find((q) => q.id === questionId);
    if (!question) return;
    const newVal = !question.isFavorited;
    try {
      const updated = await requestJson<QuestionItem>(`/questions/${questionId}/favorite`, {
        method: 'POST',
        body: JSON.stringify({ isFavorited: newVal }),
      });
      setQuestions((prev) => prev.map((q) => (q.id === questionId ? updated : q)));
      if (selectedQuestion?.id === questionId) {
        setSelectedQuestion(updated);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '收藏操作失败');
    }
  }

  async function handleUpdateCategory(categoryId: number | null) {
    if (!selectedQuestion) return;
    try {
      const updated = await requestJson<QuestionItem>(`/questions/${selectedQuestion.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ categoryId }),
      });
      setSelectedQuestion(updated);
      setQuestions((prev) => prev.map((q) => (q.id === updated.id ? updated : q)));
    } catch (err) {
      setError(err instanceof Error ? err.message : '分类更新失败');
    }
  }

  async function handleTagsChange(tagIds: number[]) {
    if (!selectedQuestion) return;
    try {
      const updated = await requestJson<QuestionItem>(`/questions/${selectedQuestion.id}/tags`, {
        method: 'POST',
        body: JSON.stringify({ tagIds }),
      });
      setSelectedQuestion(updated);
      setQuestions((prev) => prev.map((q) => (q.id === updated.id ? updated : q)));
      // Refresh tag list in case new tags were created
      loadTaxonomy();
    } catch (err) {
      setError(err instanceof Error ? err.message : '标签更新失败');
    }
  }

  async function handleCreateCategory(name: string) {
    try {
      const resp = await requestJson<{ id: number; name: string }>('/categories', {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
      await loadTaxonomy();
      return { id: resp.id, name: resp.name, questionCount: 0, parentId: null };
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建分类失败');
      return null;
    }
  }

  async function handleMoveQuestion(questionId: number, categoryId: number | null) {
    try {
      await requestJson<object>(`/questions/${questionId}`, {
        method: 'PATCH',
        body: JSON.stringify({ categoryId }),
      });
      setQuestions((prev) =>
        prev.map((q) => (q.id === questionId ? { ...q, categoryId } : q))
      );
      if (selectedQuestion?.id === questionId) {
        setSelectedQuestion((prev) => (prev ? { ...prev, categoryId } : prev));
      }
      loadTaxonomy();
    } catch (err) {
      setError(err instanceof Error ? err.message : '移动题目失败');
    }
  }

  function handleTagFilter(tagId: number | null) {
    setTagFilter(tagId);
  }

  function handleFavoritedFilter(val: boolean) {
    setFavoritedFilter(val);
  }

  const handleSidebarResize = useCallback((delta: number) => {
    setSidebarWidth((prev) => clamp(prev + delta, SIDEBAR_MIN, SIDEBAR_MAX));
  }, []);

  const handleDetailResize = useCallback((delta: number) => {
    setDetailWidth((prev) => clamp(prev - delta, DETAIL_MIN, DETAIL_MAX));
  }, []);

  const gridCols = `80px ${sidebarOpen ? `minmax(${SIDEBAR_MIN}px, ${sidebarWidth}px)` : '36px'} 6px minmax(460px, 1fr) 6px ${detailOpen ? `minmax(${DETAIL_MIN}px, ${detailWidth}px)` : '36px'}`;

  return (
    <div className="app-shell">
      <TopBar onImport={handleImport} importing={importing} importProgress={batchProgress} />
      <div
        className={`workspace${!sidebarOpen ? ' sidebar-collapsed' : ''}${!detailOpen ? ' detail-collapsed' : ''}${isResizing ? ' is-resizing' : ''}`}
        style={{ gridTemplateColumns: gridCols }}
      >
        <SideNavigation />
        <QuestionSidebar
          questions={questions}
          activeId={selectedQuestion?.id ?? null}
          onSelect={(question) => {
            selectedQuestionIdRef.current = question.id;
            ++detailLoadVersion.current;
            setAnalysis(null); setChatMessages([]); setEditing(false); setSelectedQuestion(question);
          }}
          onDelete={handleDeleteQuestion}
          deletingId={deletingId}
          deleteConfirmId={deleteConfirmId}
          setDeleteConfirmId={setDeleteConfirmId}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => setSidebarOpen((v) => !v)}
          categoryTree={categoryTree}
          uncategorizedCount={uncategorizedCount}
          totalCount={totalCount}
          tags={allTags}
          activeTagFilter={tagFilter}
          onTagFilter={handleTagFilter}
          favoritedFilter={favoritedFilter}
          onFavoritedFilter={handleFavoritedFilter}
          reviewFilter={reviewFilter}
          onReviewFilter={setReviewFilter}
          onToggleFavorite={handleToggleFavorite}
          onCreateCategory={handleCreateCategory}
          onRequestDeleteCategory={setCategoryDeleteTarget}
          onMoveQuestion={handleMoveQuestion}
        />
        <ResizableDivider
          onResize={handleSidebarResize}
          disabled={!sidebarOpen}
          onDragStart={() => setIsResizing(true)}
          onDragEnd={() => setIsResizing(false)}
        />
        <ReasoningCenter
          hintSession={hintSessions[selectedQuestion?.id ?? 0]}
          onHint={handleHint}
          onReturnToAnswer={() => {
            if (selectedQuestion) { setPracticeMode(prev => ({ ...prev, [selectedQuestion.id]: true })); setDetailOpen(true); }
          }}
          onRevealAnalysis={revealAnalysis}
          onSaveExcerpt={(message) => { setNoteExcerpt(message); setNotesOpen(true); setDetailOpen(true); }}
          question={selectedQuestion}
          analysis={analysis?.questionId === selectedQuestion?.id ? analysis : null}
          messages={chatMessages}
          reply={reply}
          setReply={setReply}
          onSendMessage={handleSendMessage}
          onRetryMessage={handleRetryMessage}
          onReanalyze={handleReanalyze}
          onGenerateLearningState={handleGenerateLearningState}
          onAgentAction={handleAgentAction}
          onConfirmProposal={handleConfirmProposal}
          onRejectProposal={handleRejectProposal}
          activeProposalId={activeProposalId}
          attachments={chatAttachments}
          onAddAttachments={handleAddChatAttachments}
          onRemoveAttachment={handleRemoveChatAttachment}
          reanalyzing={reanalyzing}
          sendingMessage={sendingMessage}
          generatingLearning={generatingLearning}
          agentActionPending={agentActionPending}
        />
        <ResizableDivider
          onResize={handleDetailResize}
          disabled={!detailOpen}
          onDragStart={() => setIsResizing(true)}
          onDragEnd={() => setIsResizing(false)}
        />
        <DetailPanel
          saving={saving}
          calibrationError={error}
          notesContent={selectedQuestion ? <div className="notes-entry">
            <button type="button" className="outline-button" onClick={() => setNotesOpen(v => !v)}>{notesOpen ? '收起本题笔记' : '本题笔记'}</button>
            {notesOpen ? <QuestionNotes key={selectedQuestion.id} questionId={selectedQuestion.id} excerpt={noteExcerpt} onExcerptUsed={() => setNoteExcerpt(null)} /> : null}
          </div> : null}
          question={selectedQuestion}
          analysis={analysis?.questionId === selectedQuestion?.id ? analysis : null}
          editing={editing}
          setEditing={setEditing}
          draftStem={draftStem}
          setDraftStem={setDraftStem}
          draftAnswer={draftAnswer}
          setDraftAnswer={setDraftAnswer}
          draftQuestionType={draftQuestionType}
          setDraftQuestionType={setDraftQuestionType}
          draftOptions={draftOptions}
          setDraftOptions={setDraftOptions}
          onSaveQuestion={handleSaveQuestion}
          onRetryOCR={handleRetryOCR}
          onRetryAnalysis={handleReanalyze}
          detailOpen={detailOpen}
          onToggleDetail={() => setDetailOpen((v) => !v)}
          showAnswer={!practiceMode[selectedQuestion?.id ?? 0] && !hintSessions[selectedQuestion?.id ?? 0]?.active}
          userSelectedOption={selectedOptions[selectedQuestion?.id ?? 0] ?? null}
          onSelectOption={handleSelectOption}
          onSubmitTextAnswer={handleSubmitTextAnswer}
          onToggleAnswer={() => {
            const qid = selectedQuestion?.id;
            if (!qid) return;
            if (hintSessionsRef.current[qid]?.active) { revealAnalysis(); return; }
            if (!practiceMode[qid]) {
              setPracticeMode((prev) => ({ ...prev, [qid]: true }));
              setSelectedOptions((prev) => {
                const next = { ...prev };
                delete next[qid];
                return next;
              });
            } else {
              setPracticeMode((prev) => {
                const next = { ...prev };
                delete next[qid];
                return next;
              });
            }
          }}
          submittingAnswer={submittingAnswer}
          categories={categoryTree}
          allTags={allTags}
          onToggleFavorite={() => {
            if (selectedQuestion) handleToggleFavorite(selectedQuestion.id);
          }}
          onCategoryChange={handleUpdateCategory}
          onTagsChange={handleTagsChange}
        />
      </div>

      {loading ? <div className="global-toast">加载中</div> : null}
      {saving ? <div className="global-toast">保存中</div> : null}
      {error ? <div className="global-toast is-error">{error}</div> : null}
      {categoryDeleteTarget ? (
        <ConfirmDialog
          title="删除分类"
          description={`确定删除“${categoryDeleteTarget.name}”？分类下的题目不会被删除，会移动到未分类。`}
          confirmText="确认删除"
          danger
          loading={deletingCategoryId === categoryDeleteTarget.id}
          onCancel={() => setCategoryDeleteTarget(null)}
          onConfirm={handleDeleteCategory}
        />
      ) : null}
    </div>
  );
}
