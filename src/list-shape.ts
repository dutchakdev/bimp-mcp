type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export interface ListLocation {
  items: unknown[];
  /** Shallow copy of the result with the located array swapped for `items`. */
  replace(items: unknown[]): unknown;
}

/**
 * Locate the list inside a BIMP/tool result: `items`, `data`, `data.rows`,
 * `data.items`, then a top-level `rows` (tool outputs such as
 * bimp_inventory_turnovers). Returns null when the result has no list.
 */
export function getListItems(result: unknown): ListLocation | null {
  if (!isObj(result)) return null;

  if (Array.isArray(result.items)) {
    return {
      items: result.items,
      replace: (items) => ({ ...result, items }),
    };
  }

  const data = result.data;
  if (Array.isArray(data)) {
    return {
      items: data,
      replace: (items) => ({ ...result, data: items }),
    };
  }

  if (isObj(data)) {
    for (const key of ["rows", "items"] as const) {
      const list = data[key];
      if (Array.isArray(list)) {
        return {
          items: list,
          replace: (items) => ({ ...result, data: { ...data, [key]: items } }),
        };
      }
    }
  }

  if (Array.isArray(result.rows)) {
    return {
      items: result.rows,
      replace: (items) => ({ ...result, rows: items }),
    };
  }

  return null;
}
