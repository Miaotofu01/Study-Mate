/**
 * DSH 0.4.0 已移除 workflow/ralph；学习模式预设不再声明这些行，也不再隔离
 * 已退役的 workflowEngine。文本检查与解析后的行检查共用这一份。
 */
export const RETIRED_WORKFLOW_IDS = ['workflow-ptc', 'tool-workflow', 'tool-ralph'];

export const RETIRED_WORKFLOW_TEXT = /@deepseek-ai\/dsh-(?:workflow-|tool-workflow|tool-ralph)|workflowEngine/;
