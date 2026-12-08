import type { InspectionReport } from '../types.js';

export function renderJsonReport(report: InspectionReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
