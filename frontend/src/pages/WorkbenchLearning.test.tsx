import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import QuestionWorkbenchPage from './QuestionWorkbenchPage';
import { requestJson } from '../utils';
import type { QuestionItem, StudyReviewPlan } from '../types';
jest.mock('../utils', () => ({ ...jest.requireActual('../utils'), requestJson: jest.fn() }));
const request = requestJson as jest.Mock;
let items: QuestionItem[];
let hint: jest.Mock;
let studyReview: jest.Mock;
const reviewPlan: StudyReviewPlan = {
  reviewFocus: '核对选项与已知条件',
  evidence: [{ source: 'attempt', quote: 'B' }, { source: 'reference_answer', quote: 'A' }],
  reviewSteps: ['逐项代入验证'],
  selfCheckQuestion: '怎样检查条件有没有遗漏？',
  selfCheckCriteria: ['先列出题干中的全部条件'],
};
beforeEach(() => {
  request.mockReset();
  hint = jest.fn(async (level: number) => ({ status: 'completed', result: { hintLevel: level, hint: `真实响应隔离样本${level}`, nextQuestion: '你准备怎样做？', revealsAnswer: false } }));
  studyReview = jest.fn(async (id: number) => ({ questionId: id, action: 'study_review', status: 'completed', result: reviewPlan }));
  items = [1, 2].map(id => ({ id, stem: `测试题${id}`, sourceType: 'image', imagePath: `question/${id}.png`, questionType: 'single_choice', isFavorited: false, ocrStatus: 'completed', analysisStatus: 'completed', correctAnswer: 'A', rawOcrText: '原文内含最终答案', structureWarnings: ['missing_options_C', 'ocr_code_review_recommended', 'ocr_math_layout_review_recommended'], options: [{ key: 'A', content: '条件甲' }, { key: 'B', content: '条件乙' }] }));
  request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/questions') return items;
    if (path === '/categories/tree') return { categories: [], uncategorized: 2 };
    if (path === '/tags') return [];
    const match = path.match(/^\/questions\/(\d+)(?:\/(.+))?$/);
    if (!match) throw new Error(path);
    const id = Number(match[1]);
    if (match[2] === 'agent-actions') {
      const body = JSON.parse(String(init?.body));
      return body.action === 'study_review' ? studyReview(id, init?.signal) : hint(body.params.hintLevel, id);
    }
    if (match[2] === 'notes') {
      if (init?.method !== 'POST') return [];
      return { id: 100, questionId: id, version: 1, updatedAt: '2026-11-20', ...JSON.parse(String(init.body)) };
    }
    if (match[2] === 'analysis') return { id: id + 5, questionId: id, provider: 'offline', isStale: items[id - 1].analysisStale, createdAt: '', content: { answer: '最终答案', summary: '最终结论', steps: ['暴露步骤'] } };
    if (match[2] === 'chat') return [{ id: id + 10, questionId: id, role: 'assistant', message: '历史回答包含答案', createdAt: '2026-10-27' }];
    if (init?.method === 'PATCH') items[id - 1] = { ...items[id - 1], ...JSON.parse(String(init.body)), analysisStale: true };
    return items[id - 1];
  });
});
async function open() {
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><QuestionWorkbenchPage /></MemoryRouter>);
  await waitFor(() => expect(screen.queryByText('加载中')).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /全部题目/ }));
  await screen.findByRole('button', { name: /测试题1/ });
  fireEvent.click(screen.getByRole('button', { name: /测试题1/ }));
  await screen.findByText('历史回答包含答案');
}

test('study review maps missing evidence, hides the check criteria, and saves through the note editor', async () => {
  items[0].userAnswer = 'B';
  studyReview.mockResolvedValueOnce({ questionId: 1, action: 'study_review', status: 'needs_input', warnings: ['missing_review_basis'] });
  await open();
  const review = within(screen.getByRole('article', { name: '复盘教练' }));
  fireEvent.click(review.getByRole('button', { name: '生成复盘' }));
  expect(await review.findByRole('alert')).toHaveTextContent('请先生成或更新本题解析');
  fireEvent.click(review.getByRole('button', { name: '重试复盘' }));
  await review.findByText(reviewPlan.selfCheckQuestion);
  const criteria = review.getByText(reviewPlan.selfCheckCriteria[0]);
  expect(criteria.closest('details')).not.toHaveAttribute('open');
  expect(review.getByText('查看核对要点')).toBeInTheDocument();
  fireEvent.click(review.getByRole('button', { name: '存为本题笔记' }));
  const noteEditor = await screen.findByRole('textbox', { name: '笔记内容' }) as HTMLTextAreaElement;
  expect(noteEditor.value).toContain(reviewPlan.selfCheckQuestion);
  expect(request.mock.calls.some(([path, init]) => path === '/questions/1/notes' && init?.method === 'POST')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '保存笔记' }));
  await screen.findByText('笔记已保存');
  const [, init] = request.mock.calls.find(([path, options]) => path === '/questions/1/notes' && options?.method === 'POST')!;
  const note = JSON.parse(init.body);
  expect(note).toMatchObject({ sourceKind: 'ai', sourceSnapshot: expect.stringContaining(reviewPlan.reviewFocus) });
});

test('review of an unanswered question is unavailable and switching questions aborts an older review', async () => {
  items[0].userAnswer = 'B';
  let resolve!: (value: unknown) => void;
  studyReview.mockReturnValueOnce(new Promise(yes => { resolve = yes; }));
  await open();
  fireEvent.click(screen.getByRole('button', { name: '生成复盘' }));
  expect(await screen.findByText('正在根据本次作答生成复盘…')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /测试题2/ }));
  await screen.findByRole('heading', { name: '测试题2' });
  expect(studyReview.mock.calls[0][1].aborted).toBe(true);
  await act(async () => resolve({ questionId: 1, action: 'study_review', status: 'completed', result: reviewPlan }));
  expect(screen.queryByText(reviewPlan.reviewFocus)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '生成复盘' })).toBeDisabled();
});
test('three hint levels, same-level retry, cross-column concealment and explicit reveal', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: '分级提示' }));
  await screen.findByText('真实响应隔离样本1');
  for (const text of ['最终答案', '最终结论', '历史回答包含答案', '暴露步骤', '原文内含最终答案']) expect(screen.queryByText(text)).not.toBeInTheDocument();
  hint.mockRejectedValueOnce(new Error('提示服务失败'));
  fireEvent.click(screen.getByRole('button', { name: '继续提示' }));
  await screen.findByText('提示服务失败');
  fireEvent.click(screen.getByRole('button', { name: '重试当前提示' }));
  await screen.findByText('真实响应隔离样本2');
  fireEvent.click(screen.getByRole('button', { name: '继续提示' }));
  await screen.findByText('真实响应隔离样本3');
  expect(hint.mock.calls.map(call => call[0])).toEqual([1, 2, 2, 3]);
  fireEvent.click(screen.getByRole('button', { name: '返回作答' }));
  expect(screen.queryByText('最终答案')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '查看完整解析' }));
  expect(screen.getByText('最终答案')).toBeInTheDocument();
  expect(screen.getByText('历史回答包含答案')).toBeInTheDocument();
});
test('in-flight hint stays with its question and reopens without skipping a level', async () => {
  await open();
  let resolve!: (value: unknown) => void;
  hint.mockReturnValueOnce(new Promise(yes => { resolve = yes; }));
  fireEvent.click(screen.getByRole('button', { name: '分级提示' }));
  fireEvent.click(screen.getByRole('button', { name: /测试题2/ }));
  await screen.findByRole('heading', { name: '测试题2' });
  await act(async () => resolve({ status: 'completed', result: { hintLevel: 1, hint: '仅属于题一', nextQuestion: '下一步？', revealsAnswer: false } }));
  expect(screen.queryByText('仅属于题一')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '分级提示' }));
  await screen.findByText('真实响应隔离样本1');
  fireEvent.click(screen.getByRole('button', { name: /测试题1/ }));
  await screen.findByText('仅属于题一');
  expect(screen.queryByText('真实响应隔离样本1')).not.toBeInTheDocument();
  expect(hint.mock.calls.map(call => call[0])).toEqual([1, 1]);
});
test('a hint marked as revealing the answer is hidden and retry stays at level one', async () => {
  await open();
  hint.mockResolvedValueOnce({ status: 'needs_review', result: { hintLevel: 1, hint: '不应显示的最终答案', nextQuestion: '检查？', revealsAnswer: true } });
  fireEvent.click(screen.getByRole('button', { name: '分级提示' }));
  await screen.findByRole('button', { name: '重试当前提示' });
  expect(screen.queryByText('不应显示的最终答案')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '重试当前提示' }));
  await screen.findByText('真实响应隔离样本1');
  expect(hint.mock.calls.map(call => call[0])).toEqual([1, 1]);
});
test('image calibration zoom, quality evidence, list/detail consistency and stale analysis without model call', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: '编辑' }));
  const dialog = within(screen.getByRole('dialog', { name: '原图对照校准' }));
  expect(dialog.getByText(/选项可能缺失/)).toHaveTextContent('代码字符');
  expect(dialog.getByText(/公式和上下标/)).toBeInTheDocument();
  fireEvent.click(dialog.getByRole('button', { name: '放大原图' }));
  expect(dialog.getByText('125%')).toBeInTheDocument();
  fireEvent.click(dialog.getByRole('button', { name: '恢复比例' }));
  expect(dialog.getByText('100%')).toBeInTheDocument();
  fireEvent.change(dialog.getByLabelText('题干'), { target: { value: '校准后题干' } });
  fireEvent.click(dialog.getByRole('button', { name: '保存校准' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.getByRole('heading', { name: '校准后题干' })).toBeInTheDocument();
  const [, patch] = request.mock.calls.find(([path, init]) => path === '/questions/1' && init?.method === 'PATCH')!;
  expect(JSON.parse(patch.body)).not.toHaveProperty('correctAnswer');
  expect(screen.getByRole('button', { name: /校准后题干/ })).toBeInTheDocument();
  expect(screen.getByText(/尚未基于当前题面更新/)).toBeInTheDocument();
  expect(hint).not.toHaveBeenCalled();
  expect(request.mock.calls.some(call => call[0].endsWith('/analyze'))).toBe(false);
});

test('explicit confirmation binds the displayed answer to the calibrated surface', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: '编辑' }));
  const dialog = within(screen.getByRole('dialog', { name: '原图对照校准' }));
  fireEvent.click(dialog.getByRole('checkbox', { name: '确认此答案适用于当前题面' }));
  fireEvent.click(dialog.getByRole('button', { name: '保存校准' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  const [, patch] = request.mock.calls.find(([path, init]) => path === '/questions/1' && init?.method === 'PATCH')!;
  expect(JSON.parse(patch.body).correctAnswer).toBe('A');
});

test('failed calibration keeps the draft and offers an inline error before retry', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: '编辑' }));
  const dialog = within(screen.getByRole('dialog', { name: '原图对照校准' }));
  fireEvent.change(dialog.getByLabelText('题干'), { target: { value: '失败后保留的草稿' } });
  request.mockRejectedValueOnce(new Error('校准保存失败，请重试'));
  fireEvent.click(dialog.getByRole('button', { name: '保存校准' }));
  await waitFor(() => expect(dialog.getByRole('alert')).toHaveTextContent('校准保存失败，请重试'));
  expect(dialog.getByLabelText('题干')).toHaveValue('失败后保留的草稿');
  expect(dialog.getByRole('button', { name: '保存校准' })).toBeEnabled();
  fireEvent.click(dialog.getByRole('button', { name: '保存校准' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.getByRole('heading', { name: '失败后保留的草稿' })).toBeInTheDocument();
});
