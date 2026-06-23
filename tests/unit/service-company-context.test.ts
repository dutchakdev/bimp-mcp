import { describe, it, expect } from "vitest";
import { BimpClient } from "../../src/client.js";

describe("describeCompany (service mode)", () => {
  it("returns the active organization context without throwing", async () => {
    const client = new BimpClient({ authProvider: "service", authUrl: "http://x", authKey: "k" });
    // stub the network request used to discover the active org
    (client as unknown as { request: unknown }).request = async () => ({
      data: [{ organization: { name: "ФОП ДУТЧАК ВІКТОРІЯ ОЛЕГІВНА" } }],
    });
    const ctx = await client.describeCompany();
    expect(ctx.mode).toBe("service");
    expect(ctx.activeOrganization).toBe("ФОП ДУТЧАК ВІКТОРІЯ ОЛЕГІВНА");
    expect(ctx.note).toMatch(/service/i);
  });

  it("reports direct mode", async () => {
    const client = new BimpClient({ authProvider: "direct", email: "e", password: "p", companyCode: "c" });
    (client as unknown as { request: unknown }).request = async () => ({ data: [] });
    const ctx = await client.describeCompany();
    expect(ctx.mode).toBe("direct");
  });
});
