import type { BimpClient } from "./client.js";
import type { UtilityTool } from "./utilities.js";

export const FIELD_MAP: Record<string, string> = {
  uuid: "GUID",
  name: "Наименование",
  fullName: "НаименованиеДляПечати",
  code: "Код",
  article: "Артикул",
  comment: "Комментарий",
  barcode: "Штрихкод",
  minStock: "МинимальныйОстаток",
  maxStock: "МаксимальныйОстаток",
  speedOfDemand: "speedOfDemand",
  insuranceReserve: "insuranceReserve",
  deliveryTerm: "deliveryTerm",
  weight: "Вес",
  height: "Высота",
  width: "Ширина",
  length: "Длина",
  plannedCost: "ПлановаяСебестоимость",
  isKit: "ЭтоНабор",
  isService: "ЭтоУслуга",
  archived: "Архив",
  type: "ТипНоменклатуры",
  unitOfMeasurementUuid: "ЕдиницаИзмерения.GUID",
  expenseAccountUuid: "СчетУчетаЗатрат.GUID",
  inventoryAccountUuid: "СчетУчетаЗапасов.GUID",
  docType: "ТипДокумента",
};

/**
 * Encode a UUID into BIMP's `Ссылка` format: base64 of the UUID bytes
 * reordered using 1C "inside-out" layout (clock_seq + node + time_hi + time_mid + time_low).
 * The server silently accepts payloads with missing/wrong Ссылка but kit composition breaks.
 */
export function uuidToReference(uuidStr: string): string {
  const hex = uuidStr.replace(/-/g, "").toLowerCase();
  if (hex.length !== 32) {
    throw new Error(`Invalid UUID: ${uuidStr}`);
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  // Inside-out: bytes[8..10] + bytes[10..16] + bytes[6..8] + bytes[4..6] + bytes[0..4]
  const reordered = new Uint8Array(16);
  reordered.set(bytes.subarray(8, 10), 0);
  reordered.set(bytes.subarray(10, 16), 2);
  reordered.set(bytes.subarray(6, 8), 8);
  reordered.set(bytes.subarray(4, 6), 10);
  reordered.set(bytes.subarray(0, 4), 12);
  return Buffer.from(reordered).toString("base64");
}

const REVERSE_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(FIELD_MAP).map(([en, cyrillic]) => [cyrillic, en])
);

export function toEnglish(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    result[REVERSE_MAP[key] ?? key] = value;
  }
  return result;
}

export function toCyrillic(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    result[FIELD_MAP[key] ?? key] = value;
  }
  return result;
}

function createNomenclaturesReadTool(client: BimpClient): UtilityTool {
  return {
    name: "bimp_nomenclatures_read",
    access: "read",
    description:
      "Read full product card including planning/accounting fields " +
      "(minStock, maxStock, speedOfDemand, insuranceReserve, deliveryTerm) " +
      "from the extended nomenclatures endpoint.",
    inputSchema: {
      type: "object",
      properties: {
        uuid: { type: "string", description: "Product UUID" },
      },
      required: ["uuid"],
    },
    handler: async (params) => {
      const uuid = params.uuid as string;
      const response = (await client.request("POST", "/org2/nomenclatures/read", {
        lang: "ru",
        uid: uuid,
      })) as { success: boolean; data: Record<string, unknown> };
      return toEnglish(response.data);
    },
  };
}

interface KitComponent {
  nomenclatureUuid: string;
  quantity: number;
  characteristicUuid?: string;
}

async function buildKitCompositionItem(
  client: BimpClient,
  component: KitComponent
): Promise<Record<string, unknown>> {
  const read = (await client.request("POST", "/org2/nomenclatures/read", {
    lang: "ru",
    uid: component.nomenclatureUuid,
  })) as { success: boolean; data: Record<string, unknown> };

  const n = read.data ?? {};
  return {
    Номенклатура: {
      Ссылка: uuidToReference(component.nomenclatureUuid),
      GUID: component.nomenclatureUuid,
      Наименование: n["Наименование"] ?? "",
      Артикул: n["Артикул"] ?? "",
      Код: n["Код"] ?? "",
      ЕдиницаИзмерения: n["ЕдиницаИзмерения"] ?? null,
      ЭтоНабор: false,
      ЭтоУслуга: n["ЭтоУслуга"] ?? false,
      ЭтоХарактеристика: false,
    },
    Характеристика: component.characteristicUuid
      ? { GUID: component.characteristicUuid }
      : null,
    Количество: component.quantity,
    leftover: 0,
    ОстатокНаСкладах: 0,
  };
}

function createNomenclaturesUpsertTool(client: BimpClient): UtilityTool {
  return {
    name: "bimp_nomenclatures_upsert",
    access: "write",
    description:
      "Create or update a product via /org2/nomenclatures/upsert (plural). " +
      "For update: uuid is required. For create: uuid is optional. " +
      "Supports planning fields (minStock, maxStock, speedOfDemand, insuranceReserve, deliveryTerm), " +
      "kit creation (isKit + kitComposition), and direct passthrough of Russian/1C fields. " +
      "When kitComposition is provided, the tool fetches each component via /org2/nomenclatures/read " +
      "to populate the Ссылка and other required fields.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        uuid: { type: "string", description: "Product UUID (required for update, optional for create)" },
        name: { type: "string", description: "Product name (required for create)" },
        article: { type: "string", description: "Product article/SKU" },
        minStock: { type: "number", description: "Minimum stock level" },
        maxStock: { type: "number", description: "Maximum stock level" },
        speedOfDemand: { type: "number", description: "Demand rate" },
        insuranceReserve: { type: "number", description: "Safety stock" },
        deliveryTerm: { type: "number", description: "Delivery time in days" },
        unitOfMeasurementUuid: { type: "string", description: "Unit of measurement UUID" },
        type: { type: "number", description: "Product type: 1=goods, 2=service" },
        isKit: { type: "boolean", description: "Mark as kit (набір). Requires kitComposition when true." },
        kitComposition: {
          type: "array",
          description: "Kit components — the tool resolves each UUID to a full 1C component block.",
          items: {
            type: "object",
            properties: {
              nomenclatureUuid: { type: "string", description: "Component product UUID" },
              quantity: { type: "number", description: "Quantity of this component in the kit" },
              characteristicUuid: { type: "string", description: "Optional product characteristic UUID" },
            },
            required: ["nomenclatureUuid", "quantity"],
          },
        },
        vatRateUuid: { type: "string", description: "VAT rate UUID (maps to СтавкаНДС.GUID)" },
        expenseAccountUuid: { type: "string", description: "Expense account UUID (maps to СчетУчетаЗатрат.GUID)" },
        inventoryAccountUuid: { type: "string", description: "Inventory account UUID" },
      },
    },
    handler: async (params) => {
      const {
        docType: _docType,
        unitOfMeasurementUuid,
        expenseAccountUuid,
        inventoryAccountUuid,
        vatRateUuid,
        isKit,
        kitComposition,
        ...rest
      } = params as Record<string, unknown>;

      const body = toCyrillic(rest);

      if (unitOfMeasurementUuid) {
        body["ЕдиницаИзмерения"] = { GUID: unitOfMeasurementUuid };
      }
      if (expenseAccountUuid) {
        body["СчетУчетаЗатрат"] = { GUID: expenseAccountUuid };
      }
      if (inventoryAccountUuid) {
        body["СчетУчетаЗапасов"] = { GUID: inventoryAccountUuid };
      }
      if (vatRateUuid) {
        body["СтавкаНДС"] = { GUID: vatRateUuid };
      }

      if (isKit === true || Array.isArray(kitComposition)) {
        body["ЭтоНабор"] = true;
        if (Array.isArray(kitComposition)) {
          const composition = await Promise.all(
            (kitComposition as KitComponent[]).map((c) =>
              buildKitCompositionItem(client, c)
            )
          );
          body["СоставНабора"] = composition;
        }
      }

      body["ТипДокумента"] = "101";

      const response = (await client.request(
        "POST",
        "/org2/nomenclatures/upsert",
        body
      )) as { success: boolean; data: { GUID: string } };
      return { uuid: response.data.GUID };
    },
  };
}

function createNomenclaturesReadListTool(client: BimpClient): UtilityTool {
  return {
    name: "bimp_nomenclatures_readList",
    access: "read",
    description:
      "List all products from the extended nomenclatures endpoint. " +
      "Returns English-mapped items including minStock field.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    handler: async () => {
      const response = (await client.request(
        "POST",
        "/org2/nomenclatures/readList",
        {}
      )) as { success: boolean; data: Array<Record<string, unknown>> };
      const items = (response.data ?? []).map(toEnglish);
      return { items, count: items.length };
    },
  };
}

export function createNomenclaturesTools(client: BimpClient): UtilityTool[] {
  return [
    createNomenclaturesReadTool(client),
    createNomenclaturesUpsertTool(client),
    createNomenclaturesReadListTool(client),
  ];
}
