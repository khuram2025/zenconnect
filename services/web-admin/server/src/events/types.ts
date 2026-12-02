/** CloudEvents 1.0 structured JSON + tenantid / correlationid (ADR 0003 §3). */
export interface Envelope<T = Record<string, unknown>> {
  specversion: "1.0";
  id: string;
  type: string;
  source: string;
  time: string;
  tenantid: string;
  correlationid?: string;
  subject?: string;
  datacontenttype: "application/json";
  dataschema: string;
  data: T;
}
