import { BrainCircuit, ChartNoAxesCombined, Compass, GraduationCap, HeartPulse, Lightbulb, ListChecks, Newspaper, NotebookPen, Presentation, Sparkles, Utensils } from 'lucide-react';

// Like BOS app icons: a small, local catalog selected by the content title,
// independent of the document's format. This is only a visual hint.
export function artifactSymbol(title: string) {
  const catalog = [
    [/大模型|人工智能|智能体|机器学习|\b(?:ai|llm|agent)\b/i, BrainCircuit],
    [/股票|投资|财务|金融|营收|预算|行情|\b(?:stock|finance|revenue|budget)\b/i, ChartNoAxesCombined],
    [/旅行|旅游|行程|出行|\b(?:travel|trip|itinerary)\b/i, Compass],
    [/饮食|食谱|餐饮|\b(?:diet|recipe|meal)\b/i, Utensils],
    [/健康|医疗|健身|\b(?:health|medical|fitness)\b/i, HeartPulse],
    [/学习|课程|教学|\b(?:study|course|learning)\b/i, GraduationCap],
    [/新闻|周报|日报|资讯|\b(?:news|weekly|daily)\b/i, Newspaper],
    [/计划|任务|清单|待办|\b(?:plan|task|checklist)\b/i, ListChecks],
    [/演讲|演示|路演|\b(?:presentation|pitch)\b/i, Presentation],
    [/创意|灵感|方案|\b(?:idea|creative|proposal)\b/i, Lightbulb],
    [/报告|笔记|记录|\b(?:report|note|memo)\b/i, NotebookPen],
  ] as const;
  return catalog.find(([pattern]) => pattern.test(title))?.[1] ?? Sparkles;
}
