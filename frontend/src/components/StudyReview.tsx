import React, { useEffect, useRef, useState } from 'react';
import type { AgentActionResponse, ChatMessage, QuestionItem, StudyReviewPlan } from '../types';
import { requestJson } from '../utils';
import MarkdownRenderer from './MarkdownRenderer';

const sourceLabels = {
  question: '题干',
  attempt: '本次作答',
  reference_answer: '参考答案',
  analysis: 'AI 解析',
};

export const reviewMessages: Record<string, string> = {
  missing_question_stem: '请先校准题干。',
  missing_user_answer: '请先提交本题作答。',
  missing_review_basis: '请先生成或更新本题解析。',
  review_context_changed: '题目、作答或解析已更新，请重新生成复盘。',
  missing_attempt_snapshot: '这条历史作答缺少当时的题面和参考依据，请先核对。',
  attempt_basis_changed: '作答时的题面或参考依据已变化，请核对后重新作答。',
};

function reviewAsMarkdown(plan: StudyReviewPlan): string {
  return [
    '## 复盘重点', plan.reviewFocus,
    '## 引用依据', plan.evidence.map(item => `${sourceLabels[item.source]}\n\n${item.quote.split('\n').map(line => `> ${line}`).join('\n')}`).join('\n\n'),
    '## 复习步骤', plan.reviewSteps.map((step, index) => `${index + 1}. ${step}`).join('\n'),
    '## 自测', plan.selfCheckQuestion,
    '## 核对要点', plan.selfCheckCriteria.map(criterion => `- ${criterion}`).join('\n'),
  ].join('\n\n');
}

export default function StudyReview({ question, hidden, onSaveExcerpt, practiceSessionQuestionId }: {
  question: Pick<QuestionItem, 'id' | 'userAnswer'>;
  practiceSessionQuestionId?: number;
  hidden: boolean;
  onSaveExcerpt?: (message: ChatMessage) => void;
}) {
  const [plan, setPlan] = useState<StudyReviewPlan | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const activeRequest = useRef<AbortController | null>(null);
  const hasAnswer = !!question.userAnswer?.trim();

  useEffect(() => () => activeRequest.current?.abort(), []);

  async function generate() {
    if (!hasAnswer || activeRequest.current) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending(true);
    setPlan(null);
    setError('');
    try {
      const response = await requestJson<AgentActionResponse<StudyReviewPlan>>(`/questions/${question.id}/agent-actions`, {
        method: 'POST', body: JSON.stringify({ action: 'study_review', practiceSessionQuestionId }), signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.action === 'study_review' && response.questionId === question.id && response.status === 'completed' && response.result) {
        setPlan(response.result);
      } else {
        const warning = response.warnings?.[0];
        setError((warning && reviewMessages[warning]) || response.error?.message || '复盘生成失败，请重试。');
      }
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '复盘生成失败，请重试。');
    } finally {
      activeRequest.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <article className="study-review hint-card" aria-label="复盘教练" hidden={hidden}>
      <header className="study-review-header">
        <h3>复盘教练</h3>
        <button type="button" className="text-button is-highlight" disabled={!hasAnswer || pending} onClick={generate}>
          {pending ? '生成中…' : plan ? '重新生成' : error ? '重试复盘' : practiceSessionQuestionId ? '复盘这次作答' : '生成复盘'}
        </button>
      </header>
      {!hasAnswer ? <p className="section-meta">{reviewMessages.missing_user_answer}</p> : null}
      {pending ? <p role="status">正在根据本次作答生成复盘…</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {plan ? <>
        <h4>复盘重点</h4>
        <MarkdownRenderer content={plan.reviewFocus} />
        <details>
          <summary>查看引用依据</summary>
          <ul className="study-review-evidence">{plan.evidence.map((item, index) => (
            <li key={index}><strong>{sourceLabels[item.source]}</strong><blockquote>{item.quote}</blockquote></li>
          ))}</ul>
        </details>
        <h4>复习步骤</h4>
        <ol>{plan.reviewSteps.map((step, index) => <li key={index}><MarkdownRenderer content={step} /></li>)}</ol>
        <h4>自测</h4>
        <MarkdownRenderer content={plan.selfCheckQuestion} />
        <details>
          <summary>查看核对要点</summary>
          <ul>{plan.selfCheckCriteria.map((criterion, index) => <li key={index}><MarkdownRenderer content={criterion} /></li>)}</ul>
        </details>
        {onSaveExcerpt ? <button type="button" className="text-button is-highlight" onClick={() => onSaveExcerpt({
          id: -Date.now(), questionId: question.id, role: 'assistant', message: reviewAsMarkdown(plan), createdAt: new Date().toISOString(),
        })}>存为本题笔记</button> : null}
      </> : null}
    </article>
  );
}
