import React from 'react';
import { render, screen } from '@testing-library/react';
import ReasoningCenter from './ReasoningCenter';
import type { QuestionItem } from '../types';

const props = {
  analysis: null, messages: [], reply: '', setReply: jest.fn(), onSendMessage: jest.fn(),
  onRetryMessage: jest.fn(), onReanalyze: jest.fn(), onGenerateLearningState: jest.fn(),
  onAgentAction: jest.fn(), onConfirmProposal: jest.fn(), onRejectProposal: jest.fn(),
  activeProposalId: null, attachments: [], onAddAttachments: jest.fn(), onRemoveAttachment: jest.fn(),
  reanalyzing: false, sendingMessage: false, generatingLearning: false, agentActionPending: false,
};

test('failed OCR offers calibration without promising analysis is running', () => {
  const question = { id: 1, stem: '', ocrStatus: 'failed', analysisStatus: 'queued' } as QuestionItem;
  render(<ReasoningCenter {...props} question={question} />);
  expect(screen.getByRole('alert')).toHaveTextContent('重试识别');
  expect(screen.getByRole('alert')).toHaveTextContent('编辑校准');
  expect(screen.queryByText('解析中')).not.toBeInTheDocument();
});

test('completed OCR stays visible while analysis is processing', () => {
  const question = { id: 1, stem: '已保存的题干', ocrStatus: 'completed', analysisStatus: 'processing' } as QuestionItem;
  render(<ReasoningCenter {...props} question={question} />);
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('已保存的题干');
  expect(screen.getByRole('status')).toHaveTextContent('解析中');
});

test('queued OCR and manually corrected questions have distinct next steps', () => {
  const question = { id: 1, stem: '', ocrStatus: 'queued', analysisStatus: 'queued' } as QuestionItem;
  const { rerender } = render(<ReasoningCenter {...props} question={question} />);
  expect(screen.getByRole('status')).toHaveTextContent('识别中');
  expect(screen.queryByText('解析中')).not.toBeInTheDocument();
  rerender(<ReasoningCenter {...props} question={{ ...question, stem: '人工录入', ocrStatus: 'completed', parseSource: 'manual_corrected', analysisStatus: 'pending' }} />);
  expect(screen.getByRole('status')).toHaveTextContent('待解析');
  expect(screen.getByRole('button', { name: '生成解析' })).toBeEnabled();
});


test('uses short progress and taxonomy labels', () => {
  const question = { id: 1, stem: '题干', ocrStatus: 'completed', analysisStatus: 'completed', categoryId: 2 } as QuestionItem;
  const analysis = { id: 1, questionId: 1, provider: 'ai-service', createdAt: '', content: {
    answer: 'A', summary: '说明', taxonomySuggestion: { categoryName: '操作系统', tagNames: ['信号量'] },
  } };
  render(<ReasoningCenter {...props} question={question} analysis={analysis} />);
  expect(screen.getByLabelText('分类与标签')).toHaveTextContent('标签：');
  expect(screen.getByLabelText('分类与标签')).toHaveTextContent('信号量');
  expect(screen.queryByText(/AI 已自动|来源：|可在题目详情/)).not.toBeInTheDocument();
});
