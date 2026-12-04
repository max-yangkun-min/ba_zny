import { getRenderer, formatToolName, getToolDisplayLabel, parsePlanUpdate, ToolUiCardView, isToolUiCard } from '@blade-hq/agent-react/tool-details';
import { parseAskUserQuestion, type ToolCallInfo } from '@blade-hq/agent-client';
import { FileCode2, Terminal, Search, ListChecks, Wrench, CheckCircle2 } from 'lucide-react';
import type { WorkToolDetail } from '../shared/types';
import { Markdown } from './Markdown';
import { McpAppView } from './McpAppView';
import { toolValue, toolMediaResult } from './tool-invocations';

const labels: Record<string, string> = {
  description: '说明', command: '命令', cwd: '工作目录', file_path: '文件', path: '路径',
  pattern: '匹配条件', query: '查询', url: '网址', content: '内容', result: '结果',
  output: '输出', stdout: '标准输出', stderr: '错误输出', exit_code: '退出码',
  code: '代码', language: '语言', tool: '工具', tool_name: '工具', arguments: '参数',
  parameters: '参数', tools: '可用工具', name: '名称', title: '标题', status: '状态',
  plan: '计划', steps: '步骤', explanation: '说明', questions: '问题', question: '问题',
  options: '选项', label: '名称', multiSelect: '允许多选', skill_name: '技能',
  err_msg: '未完成原因', error: '错误信息', task_id: '后台任务', timeout: '超时',
  html: '页面内容', resourceHTML: '页面内容', message: '执行说明', step: '步骤',
  type: '类型', text: '正文', skill: '技能', offset: '起始行', limit: '数量限制',
};
const states: Record<string, string> = { pending: '待处理', in_progress: '进行中', completed: '已完成', failed: '未完成', submitted: '已提交', cancelled: '已停止' };

function parse(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function Value({ value, field = '' }: { value: unknown; field?: string }) {
  if (value === undefined || value === null || value === '') return <span className="tool-empty">无内容</span>;
  if (typeof value === 'boolean') return <span>{value ? '是' : '否'}</span>;
  if (typeof value === 'number') return <span>{value}</span>;
  if (typeof value === 'string') {
    if (field === 'status') return <span className="tool-state" data-status={value}>{states[value] ?? value}</span>;
    if (['code', 'command', 'stdout', 'stderr', 'output', 'file_path', 'path', 'cwd', 'html', 'resourceHTML'].includes(field)) return <pre><code>{value}</code></pre>;
    return <div className="markdown"><Markdown>{value}</Markdown></div>;
  }
  if (Array.isArray(value)) return <ol className="tool-value-list">{value.map((item, index) => <li key={index}><Value value={item} /></li>)}</ol>;
  if (typeof value === 'object') return <dl className="tool-fields">{Object.entries(value).map(([key, item]) => <div key={key}><dt>{labels[key] ?? key}</dt><dd><Value value={item} field={key} /></dd></div>)}</dl>;
  return <span>{String(value)}</span>;
}

export default function BuiltinToolDetails({ detail, id }: { detail: WorkToolDetail; id: string }) {
  const name = formatToolName(detail.name);
  const Renderer = getRenderer(name);
  const result = parse(detail.result);
  const error = Boolean(result && typeof result === 'object' && 'error' in result && result.error);
  const toolCall: ToolCallInfo = {
    id, name, arguments: typeof detail.arguments === 'string' ? detail.arguments : JSON.stringify(detail.arguments ?? {}),
    result: Array.isArray(result) ? toolMediaResult(result) : typeof detail.result === 'object' && detail.result !== null ? JSON.stringify(detail.result) : detail.result,
    status: error ? 'error' : 'done',
  };
  const questions = name === 'AskUserQuestion' ? parseAskUserQuestion(toolCall.arguments) : null;
  const plan = name === 'UpdatePlan' ? parsePlanUpdate(toolCall.arguments) : null;
  const meta = result && typeof result === 'object' && '_meta' in result ? result._meta : null;
  const ui = meta && typeof meta === 'object' && 'ui' in meta ? meta.ui : null;
  const html = name === 'RenderHtml' && isToolUiCard(ui) && typeof ui.resourceHTML === 'string' ? ui : null;
  const Icon = name === 'submit_result' ? CheckCircle2 : /Bash|CodeMode/.test(name) ? Terminal : /Read|Write|Edit|Skill/.test(name) ? FileCode2 : /Grep|Glob|Ls|Search|Fetch/.test(name) ? Search : /plan/i.test(name) ? ListChecks : Wrench;
  return <div className="work-rich-tool">
    <div className="tool-kind"><Icon size={18} /><span>{getToolDisplayLabel({ ...toolCall, arguments: '{}' })}</span><small>{name}</small></div>
    {questions ? <div className="tool-sections">
      {questions.questions.map((question, index) => <section key={index}>
        <div className="tool-question-heading"><h4>问题 {index + 1}</h4><span>{question.multiSelect ? '可多选' : '单选'}</span></div>
        <div className="markdown"><Markdown>{question.question}</Markdown></div>
        <ul className="tool-question-options">{question.options.map((option, optionIndex) => <li key={optionIndex}>
          <strong>{option.label}</strong>{option.description && <div className="markdown"><Markdown>{option.description}</Markdown></div>}
        </li>)}</ul>
      </section>)}
      <p className="tool-empty">请在聊天中的提问卡片查看和提交回答。</p>
      {error && <section data-error><h4>执行未完成</h4><Value value={result} /></section>}
    </div> : Renderer ? <div className={name === 'submit_result' ? 'markdown' : undefined}><Renderer toolCall={toolCall} /></div> : detail.mcpApp ? <McpAppView card={detail.mcpApp} /> : html ? <ToolUiCardView card={html} /> : plan ? <ol className="tool-plan">{plan.plan.map((item, index) => <li key={index}><span className="tool-plan-index">{item.status === 'completed' ? <CheckCircle2 size={17} /> : index + 1}</span><div><p>{item.step}</p><span className="tool-state" data-status={item.status}>{states[item.status]}</span></div></li>)}</ol> : <div className="tool-sections"><section><h4>调用内容</h4><Value value={parse(detail.arguments)} /></section><section data-error={error || undefined}><h4>{error ? '执行未完成' : '执行结果'}</h4><Value value={result} field={name === 'ReadSkill' ? 'output' : ''} /></section></div>}
    {plan && error && <div className="tool-error"><Value value={result} /></div>}
    <details className="tool-original"><summary>查看原始调用</summary><h4>工具名称</h4><pre>{detail.name}</pre><h4>参数</h4><pre>{toolValue(detail.arguments)}</pre><h4>返回结果</h4><pre>{toolValue(detail.result)}</pre></details>
  </div>;
}
