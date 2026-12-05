// Client for the YooKassa MCP server (hackathon edition).
// The merchant token stays inside this process: user-facing agents talk to
// our own MCP server and never see it.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export type Money = { value: string; currency: "RUB" };

export type ReceiptItem = {
  description: string;
  quantity: number;
  amount: Money;
  vat_code: number;
  payment_subject: string;
  payment_mode: string;
  measure: string;
};

export type Receipt = {
  customer: { email?: string; phone?: string };
  items: ReceiptItem[];
  tax_system_code: number;
  internet: boolean;
};

export type PaymentResult = {
  id: string;
  status: string;
  amount: Money;
  confirmation_url?: string;
  description?: string;
  payment_method?: { id?: string; saved?: boolean; type?: string; title?: string };
  /** The hackathon server returns the saved method as a flat id. */
  payment_method_id?: string;
  created_at?: string;
};

export type InvoiceResult = {
  id: string;
  status: string;
  amount: Money;
  url?: string;
  payment_details?: { id?: string; status?: string };
  expires_at?: string;
  description?: string;
};

export type RefundResult = {
  id: string;
  payment_id: string;
  status: string;
  amount: Money;
  created_at: string;
};

export type ReceiptInfo = {
  id: string;
  type: string;
  status: string;
  payment_id?: string;
  refund_id?: string;
  fiscal_document_number?: string;
};

export interface PaymentsGateway {
  createInvoice(input: {
    amount: Money;
    cart: { description: string; price: Money; quantity: number }[];
    expires_at: string;
    description?: string;
    receipt?: Receipt;
  }): Promise<InvoiceResult>;
  getInvoice(id: string): Promise<InvoiceResult>;
  createPayment(input: {
    amount: Money;
    description?: string;
    receipt?: Receipt;
    save_payment_method?: "required" | "optional";
    payment_method_id?: string;
  }): Promise<PaymentResult>;
  getPayment(id: string): Promise<PaymentResult>;
  createRefund(input: {
    payment_id: string;
    amount: Money;
    description?: string;
    receipt?: Receipt;
  }): Promise<RefundResult>;
  getReceipts(filter: { payment_id?: string; refund_id?: string }): Promise<ReceiptInfo[]>;
  listPayments(filter: { created_at_gte?: string; status?: string; limit?: number }): Promise<PaymentResult[]>;
  listRefunds(filter: { created_at_gte?: string; payment_id?: string; limit?: number }): Promise<RefundResult[]>;
}

export class YooKassaError extends Error {
  constructor(
    readonly tool: string,
    message: string,
  ) {
    super(message);
  }
}

export class YooKassaMcp implements PaymentsGateway {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;

  constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    if (!this.connecting) {
      this.connecting = (async () => {
        const client = new Client({ name: "omni-autopilot", version: "0.1.0" });
        const transport = new StreamableHTTPClientTransport(new URL(this.url), {
          requestInit: { headers: { Authorization: `Bearer ${this.token}` } },
        });
        await client.connect(transport);
        this.client = client;
        return client;
      })().catch((err) => {
        this.connecting = null;
        throw err;
      });
    }
    return this.connecting;
  }

  async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    let client = await this.connect();
    let res;
    try {
      res = await client.callTool({ name: tool, arguments: args });
    } catch (err) {
      // Session may have expired: reconnect once.
      this.client = null;
      this.connecting = null;
      client = await this.connect();
      res = await client.callTool({ name: tool, arguments: args });
    }
    const content = (res.content as { type: string; text?: string }[] | undefined) ?? [];
    const text = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
    if (res.isError) throw new YooKassaError(tool, text.slice(0, 500) || "YooKassa returned an error");
    if (res.structuredContent) return res.structuredContent as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new YooKassaError(tool, `Unexpected response from ${tool}`);
    }
  }

  createInvoice(input: Parameters<PaymentsGateway["createInvoice"]>[0]) {
    return this.call<InvoiceResult>("create_invoice", input);
  }
  getInvoice(id: string) {
    return this.call<InvoiceResult>("get_invoice", { id });
  }
  createPayment(input: Parameters<PaymentsGateway["createPayment"]>[0]) {
    return this.call<PaymentResult>("create_payment", input);
  }
  getPayment(id: string) {
    return this.call<PaymentResult>("get_payment", { id });
  }
  createRefund(input: Parameters<PaymentsGateway["createRefund"]>[0]) {
    return this.call<RefundResult>("create_refund", input);
  }
  async getReceipts(filter: { payment_id?: string; refund_id?: string }) {
    const r = await this.call<{ items?: ReceiptInfo[] }>("get_receipts", filter);
    return r.items ?? [];
  }
  async listPayments(filter: { created_at_gte?: string; status?: string; limit?: number }) {
    const r = await this.call<{ items?: PaymentResult[] }>("get_payments", filter);
    return r.items ?? [];
  }
  async listRefunds(filter: { created_at_gte?: string; payment_id?: string; limit?: number }) {
    const r = await this.call<{ items?: RefundResult[] }>("get_refunds", filter);
    return r.items ?? [];
  }
}
