import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { SubmitResultRenderer } from '../../src/chat/tool-renderers/SubmitResultRenderer';

describe('submit_result presentation', () => {
  it('renders the submitted report as Markdown instead of the native acknowledgement', () => {
    render(<SubmitResultRenderer toolCall={{ id: 'submit', name: 'submit_result', status: 'done', arguments: JSON.stringify({ description: '交付调研结果', result: '# 对比结论\n\n**建议方案 A**\n\n| 模型 | 结论 |\n| --- | --- |\n| A | 已核实 |', err_msg: '' }), result: '{"status":"submitted"}' }} />);
    expect(screen.getByRole('heading', { name: '对比结论' })).toBeTruthy();
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getByText('建议方案 A').tagName).toBe('STRONG');
    expect(screen.queryByText('{"status":"submitted"}')).toBeNull();
  });
  it('keeps an unfinished reason from the submission even when the tool acknowledges it', () => {
    render(<SubmitResultRenderer toolCall={{ id: 'submit', name: 'submit_result', status: 'done', arguments: JSON.stringify({ description: '调研暂未完成', result: '已核验公开资料。', err_msg: '等待补充内部数据。' }), result: '{"status":"submitted"}' }} />);
    expect(screen.getByText('任务未完成')).toBeTruthy();
    expect(screen.getByText('等待补充内部数据。')).toBeTruthy();
    expect(screen.getByText('已核验公开资料。')).toBeTruthy();
  });
});
