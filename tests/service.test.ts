import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { testDatabase } from "../server/db.js";
import { createUser } from "../server/auth.js";
import { Service } from "../server/service.js";
import {
  productSchema,
  type Product,
  type Dish,
  type User,
} from "../src/shared.js";
import { externalSearch } from "../server/search.js";
import { getMenuRecipe } from "../src/menu-shared.js";
let database: Awaited<ReturnType<typeof testDatabase>>;
let a: Service, b: Service, p: Product;
const provider = vi.fn(async () => ({
  products: [
    productSchema.parse({
      name: "External oats",
      brand: "Fresh",
      nutrients: { calories: 300 },
      source: "openfoodfacts",
      sourceId: "12345678",
    }),
  ],
  warnings: [],
}));
beforeAll(async () => {
  database = await testDatabase();
  const id = await createUser(database, "alice", "long-password-12345");
  const id2 = await createUser(database, "bob", "long-password-12345");
  a = new Service(
    database,
    {
      id,
      username: "alice",
      timezone: "America/Los_Angeles",
      unitSystem: "metric",
    },
    provider,
  );
  b = new Service(
    database,
    { id: id2, username: "bob", timezone: "UTC", unitSystem: "metric" },
    provider,
  );
  p = await a.run("save_product", {
    product: {
      name: "Rolled oats",
      brand: "Daily",
      nutrients: { calories: 400, protein: 10, carbs: 60, fat: 8, sugar: 2 },
      portions: [{ label: "cup", unit: "cup", grams: 80 }],
    },
  });
});
afterAll(async () => {
  vi.restoreAllMocks();
  await database.close();
});
const input = (extra: object = {}) => ({
  productId: p.id,
  amount: 100,
  unit: "g",
  date: "2026-09-22",
  meal: "breakfast",
  idempotencyKey: randomUUID(),
  ...extra,
});
describe("food diary service", () => {
  it("returns fresh account-local daily totals and effective targets for logs and retries", async () => {
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2028-01-02T01:00:00Z"));
    try {
      const a = new Service(
        database,
        {
          id: await createUser(database, "summary-la", "long-password-12345"),
          username: "summary-la",
          timezone: "America/Los_Angeles",
          unitSystem: "metric",
        },
        provider,
      );
      const b = new Service(
        database,
        {
          id: await createUser(database, "summary-utc", "long-password-12345"),
          username: "summary-utc",
          timezone: "UTC",
          unitSystem: "metric",
        },
        provider,
      );
      const product = await a.run("save_product", {
        product: {
          name: "Summary oats",
          nutrients: { calories: 200, protein: 10, carbs: 30, fat: 4 },
        },
      });
      const request = {
        productId: product.id,
        amount: 100,
        unit: "g",
        date: "2028-01-01",
        idempotencyKey: randomUUID(),
      };
      const goals = await a.run("get_goals", {
        start: request.date,
        end: request.date,
      });
      await a.run("save_goals", {
        effectiveDate: request.date,
        targets: { ...goals.settings.targets, calories: 2300, protein: 170 },
      });
      await a.run("save_goals", {
        effectiveDate: "2028-01-02",
        targets: { ...goals.settings.targets, calories: 2500 },
      });
      const result = await a.run("log_food", request);
      expect(result.todayStats).toEqual({
        date: request.date,
        timezone: "America/Los_Angeles",
        entryCount: 1,
        totals: {
          calories: 200,
          protein: 10,
          carbs: 30,
          fat: 4,
          saturatedFat: null,
          fiber: null,
        },
        targets: {
          calories: 2300,
          protein: 170,
          carbs: 208,
          fat: 70,
          saturatedFat: 20,
          fiber: 30,
        },
        missingNutrients: ["saturatedFat", "fiber"],
      });
      const fiber = await a.run("save_product", {
        product: {
          name: "Fiber oats",
          nutrients: {
            calories: 100,
            protein: 5,
            carbs: 15,
            fat: 2,
            saturatedFat: 0.5,
            fiber: 3,
          },
        },
      });
      await a.run("log_food", {
        ...request,
        productId: fiber.id,
        idempotencyKey: randomUUID(),
      });
      const retry = await a.run("log_food", request);
      expect(retry.replayed).toBe(true);
      expect(retry.todayStats).toMatchObject({
        entryCount: 2,
        totals: {
          calories: 300,
          protein: 15,
          carbs: 45,
          fat: 6,
          saturatedFat: 0.5,
          fiber: 3,
        },
        missingNutrients: ["saturatedFat", "fiber"],
      });
      const historical = await a.run("log_food", {
        ...request,
        date: "2027-12-31",
        idempotencyKey: randomUUID(),
      });
      expect(historical.todayStats).toEqual(retry.todayStats);
      const otherProduct = await b.run("save_product", {
        product: { name: "Other account", nutrients: { calories: 500 } },
      });
      const other = await b.run("log_food", {
        ...request,
        productId: otherProduct.id,
        idempotencyKey: randomUUID(),
      });
      expect(other.todayStats).toMatchObject({
        date: "2028-01-02",
        timezone: "UTC",
        entryCount: 0,
        totals: {
          calories: 0,
          protein: 0,
          carbs: 0,
          fat: 0,
          saturatedFat: 0,
          fiber: 0,
        },
        missingNutrients: [],
      });
    } finally {
      clock.mockRestore();
    }
  });
  it("creates reviewed menu dishes with scaled grams and saved-food nutrition, without logging", async () => {
    const recipes = await a.run("list_menu_recipes", { query: "frittata" });
    expect(
      recipes.some((recipe: { id: string }) => recipe.id === "tuna-frittata"),
    ).toBe(true);
    const recipe = await a.run("get_menu_recipe", {
      recipeId: "tuna-frittata",
    });
    expect(recipe.title).toBe(getMenuRecipe(recipe.id, "en")!.title);
    expect(
      (await a.run("get_menu_recipe", { recipeId: recipe.id, language: "ru" }))
        .title,
    ).not.toBe(recipe.title);
    const food = await a.run("save_product", {
      product: {
        name: "Reviewed ingredient",
        nutrients: { calories: 200, protein: 10 },
      },
    });
    const ingredients = getMenuRecipe(recipe.id)!.ing.flatMap(
      ([key, amount], index) =>
        key !== "#" && typeof amount === "number" && amount > 0
          ? [{ index, productId: food.id, amount: amount * 2 }]
          : [],
    );
    const before = await a.run("get_stats", {
      start: "2026-09-22",
      end: "2026-09-22",
    });
    const dish: Dish = await a.run("create_menu_dish", {
      recipeId: recipe.id,
      servings: recipe.servings * 2,
      ingredients,
    });
    expect(dish.ingredients.map((i) => i.amount)).toEqual(
      ingredients.map((i) => i.amount),
    );
    expect(dish.servings).toBe(recipe.servings * 2);
    expect(dish.notes).toContain("Menu: tuna-frittata");
    expect(dish.notes).toContain("To-taste ingredients omitted");
    const preview = await a.run("preview_dish", {
      dish: {
        name: dish.name,
        servings: dish.servings,
        ingredients: dish.ingredients,
      },
    });
    expect(preview.total.calories).toBeCloseTo(
      ingredients.reduce((total, i) => total + i.amount * 2, 0),
    );
    expect(
      await a.run("get_stats", { start: "2026-09-22", end: "2026-09-22" }),
    ).toEqual(before);
  });
  it("rejects incomplete, duplicate, invalid and cross-user menu mappings atomically", async () => {
    const recipe = getMenuRecipe("tuna-frittata")!;
    const ingredients = recipe.ing.flatMap(([key, amount], index) =>
      key !== "#" && typeof amount === "number" && amount > 0
        ? [{ index, productId: p.id, amount }]
        : [],
    );
    const request = {
      recipeId: recipe.id,
      servings: recipe.servings,
      ingredients,
    };
    const before = await a.run("list_dishes", {});
    await expect(
      a.run("create_menu_dish", {
        ...request,
        ingredients: ingredients.slice(1),
      }),
    ).rejects.toMatchObject({ code: "clarification_required" });
    await expect(
      a.run("create_menu_dish", {
        ...request,
        ingredients: [...ingredients, ingredients[0]],
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      a.run("create_menu_dish", {
        ...request,
        ingredients: [...ingredients, { ...ingredients[0], index: 999 }],
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    const foreign = await b.run("save_product", {
      product: { name: "Private ingredient", nutrients: { calories: 100 } },
    });
    await expect(
      a.run("create_menu_dish", {
        ...request,
        ingredients: ingredients.map((i, index) =>
          index === 0 ? { ...i, productId: foreign.id } : i,
        ),
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await b.run("delete_product", { id: foreign.id });
    await expect(
      a.run("create_menu_dish", { ...request, servings: 0 }),
    ).rejects.toMatchObject({ code: "clarification_required" });
    await expect(
      a.run("create_menu_dish", {
        ...request,
        ingredients: ingredients.map((i, index) =>
          index === 0 ? { ...i, amount: 0 } : i,
        ),
      }),
    ).rejects.toMatchObject({ code: "clarification_required" });
    await expect(
      a.run("get_menu_recipe", { recipeId: "missing" }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await a.run("list_dishes", {})).toEqual(before);
  });
  it("follows indexed recipe and ingredient dependencies, replacing links when a recipe changes", async () => {
    const food = await a.run("save_product", {
      product: {
        name: "Linked rice",
        nutrients: { calories: 360 },
        portions: [{ label: "scoop", unit: "piece", grams: 50 }],
      },
    });
    const other = await a.run("save_product", {
      product: { name: "Other grain", nutrients: { calories: 200 } },
    });
    const recipe = {
      name: "Cooked rice",
      ingredients: [{ productId: food.id, amount: 100, unit: "g" }],
      servings: 2,
      cookedWeight: 300,
    };
    const dish = await a.run("save_dish", { dish: recipe });
    const request = {
      dishId: dish.id,
      amount: 150,
      unit: "g",
      date: "2026-06-01",
      idempotencyKey: randomUUID(),
    };
    const logged = await a.run("log_food", request);
    expect(logged.entry).toMatchObject({
      nutrients: { calories: 180 },
      items: [{ grams: 50 }],
    });
    const serving = await a.run("log_food", {
      ...request,
      amount: 1,
      unit: "serving",
      idempotencyKey: randomUUID(),
    });
    const piece = await a.run(
      "log_food",
      input({
        productId: food.id,
        amount: 1,
        unit: "piece",
        portionLabel: "scoop",
        date: request.date,
      }),
    );
    const stats = async () =>
      (await a.run("get_stats", { start: request.date, end: request.date }))
        .entries;
    await a.run("save_product", {
      id: food.id,
      product: {
        name: "Corrected rice",
        nutrients: { calories: 400 },
        portions: [{ label: "scoop", unit: "piece", grams: 60 }],
      },
    });
    let entries = await stats();
    expect(
      entries.find((e: any) => e.id === logged.entry.id).nutrients.calories,
    ).toBe(200);
    expect(
      entries.find((e: any) => e.id === piece.entry.id).nutrients.calories,
    ).toBe(240);
    await a.run("save_dish", {
      id: dish.id,
      dish: {
        ...recipe,
        ingredients: [{ productId: other.id, amount: 200, unit: "g" }],
        servings: 4,
        cookedWeight: 600,
      },
    });
    entries = await stats();
    expect(
      entries.find((e: any) => e.id === logged.entry.id).nutrients.calories,
    ).toBe(100);
    expect(
      entries.find((e: any) => e.id === serving.entry.id).nutrients.calories,
    ).toBe(100);
    const links = await database.query(
      "SELECT source_id FROM entry_dependencies WHERE user_id=$1 AND entry_id=$2 AND kind='products'",
      [a.user.id, logged.entry.id],
    );
    expect(links.rows.map((r) => r.source_id)).toEqual([other.id]);
    await a.run("save_product", {
      id: other.id,
      product: { name: "Other grain", nutrients: { calories: 300 } },
    });
    const replay = await a.run("log_food", request);
    expect(replay).toMatchObject({
      replayed: true,
      entry: {
        id: logged.entry.id,
        autoUpdate: true,
        nutrients: { calories: 150 },
        revision: 3,
      },
    });
    await expect(
      a.run("update_entry", {
        id: logged.entry.id,
        date: request.date,
        meal: "snack",
        notes: "stale",
        expectedRevision: 0,
      }),
    ).rejects.toMatchObject({ code: "entry_conflict" });
    await expect(
      b.run("save_dish", { id: dish.id, dish: recipe }),
    ).rejects.toThrow();
    await a.run("delete_dish", { id: dish.id });
    await a.run("save_product", {
      id: other.id,
      product: { name: "Other grain", nutrients: { calories: 500 } },
    });
    expect((await a.run("log_food", request)).entry).toMatchObject({
      autoUpdate: false,
      nutrients: { calories: 150 },
    });
  });
  it("preserves legacy, deleted and manually customized entries while metadata edits remain linked", async () => {
    const product = await a.run("save_product", {
      product: { name: "Linked food", nutrients: { calories: 100 } },
    });
    const request = input({ productId: product.id, date: "2026-06-02" });
    const normal = (await a.run("log_food", request)).entry;
    const fixed = (
      await a.run("log_food", { ...request, idempotencyKey: randomUUID() })
    ).entry;
    const legacy = (
      await a.run("log_food", { ...request, idempotencyKey: randomUUID() })
    ).entry;
    const deleted = (
      await a.run("log_food", { ...request, idempotencyKey: randomUUID() })
    ).entry;
    await database.query(
      "UPDATE entries SET source_input=NULL,data=data-'autoUpdate' WHERE user_id=$1 AND id=$2",
      [a.user.id, legacy.id],
    );
    await database.query(
      "DELETE FROM entry_dependencies WHERE user_id=$1 AND entry_id=$2",
      [a.user.id, legacy.id],
    );
    await a.run("delete_entry", { id: deleted.id });
    const metadata = {
      date: request.date,
      meal: "lunch",
      notes: "Keep this note",
    };
    await a.run("update_entry", {
      id: normal.id,
      ...metadata,
      name: normal.name,
      amount: normal.amount,
      unit: normal.unit,
      items: normal.items,
      expectedRevision: 0,
    });
    await a.run("update_entry", {
      id: fixed.id,
      ...metadata,
      items: [{ name: "Manual", grams: 100, nutrients: { calories: 80 } }],
      expectedRevision: 0,
    });
    await a.run("save_product", {
      id: product.id,
      product: { name: "Changed", nutrients: { calories: 200 } },
    });
    const entries = (
      await a.run("get_stats", { start: request.date, end: request.date })
    ).entries;
    expect(entries.find((e: any) => e.id === normal.id)).toMatchObject({
      ...metadata,
      autoUpdate: true,
      nutrients: { calories: 200 },
    });
    expect(entries.find((e: any) => e.id === fixed.id)).toMatchObject({
      autoUpdate: false,
      nutrients: { calories: 80 },
    });
    expect(
      entries.find((e: any) => e.id === legacy.id).nutrients.calories,
    ).toBe(100);
    expect(
      (
        await database.query(
          "SELECT data FROM entries WHERE user_id=$1 AND id=$2",
          [a.user.id, deleted.id],
        )
      ).rows[0].data.nutrients.calories,
    ).toBe(100);
    await a.run("delete_product", { id: product.id });
    expect((await a.run("log_food", request)).entry).toMatchObject({
      autoUpdate: false,
      nutrients: { calories: 200 },
    });
  });
  it("rolls back source corrections if a linked portion becomes invalid", async () => {
    const original = {
      name: "Portioned",
      nutrients: { calories: 100 },
      portions: [{ label: "one", unit: "piece", grams: 50 }],
    };
    const product = await a.run("save_product", { product: original });
    const request = input({
      productId: product.id,
      unit: "piece",
      amount: 1,
      portionLabel: "one",
      date: "2026-06-03",
    });
    await a.run("log_food", request);
    await expect(
      a.run("save_product", {
        id: product.id,
        product: { ...original, portions: [], nutrients: { calories: 500 } },
      }),
    ).rejects.toMatchObject({ code: "linked_entry_invalid" });
    expect(await a.get("products", product.id)).toMatchObject(original);
    expect((await a.run("log_food", request)).entry).toMatchObject({
      nutrients: { calories: 50 },
    });
    const dish = await a.run("save_dish", {
      dish: {
        name: "Custom",
        ingredients: [{ productId: product.id, amount: 100, unit: "g" }],
        servings: 2,
      },
    });
    const custom = {
      dishId: dish.id,
      amount: 1,
      unit: "serving",
      ingredients: [{ productId: product.id, amount: 50, unit: "g" }],
      date: request.date,
      idempotencyKey: randomUUID(),
    };
    await a.run("log_food", custom);
    await Promise.all([
      a.run("save_product", {
        id: product.id,
        product: { ...original, nutrients: { calories: 200 } },
      }),
      a.run("log_food", { ...request, idempotencyKey: randomUUID() }),
    ]);
    const stats = await a.run("get_stats", {
      start: request.date,
      end: request.date,
    });
    expect(
      stats.entries
        .filter((e: any) => e.autoUpdate)
        .map((e: any) => e.nutrients.calories),
    ).toEqual([100, 100]);
    expect((await a.run("log_food", custom)).entry).toMatchObject({
      autoUpdate: false,
      nutrients: { calories: 25 },
    });
  });
  it("isolates every owner read/write and choice", async () => {
    expect(await b.run("list_products", {})).toEqual([]);
    await expect(
      b.run("save_product", { id: p.id, product: pInput("Other") }),
    ).rejects.toThrow("not found");
    await expect(b.run("delete_product", { id: p.id })).rejects.toThrow(
      "not found",
    );
    await expect(
      b.run("remember_choice", { query: "oats", productId: p.id }),
    ).rejects.toThrow("another account");
    await expect(b.run("log_food", input())).rejects.toThrow("another account");
  });
  it("asks for missing/invalid fields and rejects impossible dates", async () => {
    await expect(a.run("log_food", {})).rejects.toMatchObject({
      code: "clarification_required",
    });
    await expect(
      a.run("log_food", input({ date: "2026-02-30" })),
    ).rejects.toMatchObject({ code: "invalid_date" });
    await expect(a.run("log_food", input({ amount: 0 }))).rejects.toMatchObject(
      { code: "clarification_required" },
    );
    await expect(
      a.run("log_food", input({ dishId: randomUUID() })),
    ).rejects.toMatchObject({ code: "clarification_required" });
    await expect(
      a.run(
        "log_food",
        input({ ingredients: [{ productId: p.id, amount: 1, unit: "g" }] }),
      ),
    ).rejects.toThrow("overrides");
  });
  it("makes concurrent retry-safe logs and detects changed payloads", async () => {
    const request = input();
    const results = await Promise.all([
      a.run("log_food", request),
      a.run("log_food", request),
    ]);
    expect(results[0].entry.id).toBe(results[1].entry.id);
    expect(results.filter((r) => r.replayed)).toHaveLength(1);
    await expect(
      a.run("log_food", { ...request, amount: 101 }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
  });
  it("recalculates linked nutrition and reports missing data without zero invention", async () => {
    const saved = await a.run("save_product", { product: pInput("Snapshot") });
    const logged = await a.run(
      "log_food",
      input({ productId: saved.id, amount: 50, date: "2026-08-01" }),
    );
    expect(logged.entry.nutrients.calories).toBe(200);
    await a.run("save_product", {
      id: saved.id,
      product: { ...pInput("Changed"), nutrients: { calories: 900 } },
    });
    const stats = await a.run("get_stats", {
      start: "2026-08-01",
      end: "2026-08-02",
    });
    expect(stats.totals.calories).toBe(450);
    expect(stats.missingNutrients).toContain("fiber");
    expect(stats.totals.fiber).toBeUndefined();
    expect(stats.days[1].count).toBe(0);
    expect(
      (await b.run("get_stats", { start: "2026-08-01", end: "2026-08-02" }))
        .entries,
    ).toEqual([]);
    await expect(
      b.run("update_entry", {
        id: logged.entry.id,
        date: "2026-08-03",
        meal: "lunch",
        notes: "",
      }),
    ).rejects.toThrow();
    const updated = await a.run("update_entry", {
      id: logged.entry.id,
      date: "2026-08-03",
      meal: "lunch",
      notes: "corrected",
    });
    expect(updated.nutrients.calories).toBe(450);
    await expect(
      b.run("delete_entry", { id: logged.entry.id }),
    ).rejects.toThrow();
    await a.run("delete_entry", { id: logged.entry.id });
    expect(
      (await a.run("get_stats", { start: "2026-08-01", end: "2026-08-03" }))
        .entries,
    ).toEqual([]);
  });
  it("requires missing calories or portion weight", async () => {
    const incomplete = await a.run("save_product", {
      product: { name: "Unknown", nutrients: { protein: 10 } },
    });
    await expect(
      a.run("log_food", input({ productId: incomplete.id })),
    ).rejects.toMatchObject({ code: "clarification_required" });
    expect(
      await a.run("resolve_food", { query: "Unknown", amount: 100, unit: "g" }),
    ).toMatchObject({
      status: "clarification_required",
      missing: ["calories per 100g"],
    });
    await expect(
      a.run("log_food", input({ unit: "piece", amount: 1 })),
    ).rejects.toMatchObject({ code: "clarification_required" });
  });
  it("does not resurrect deleted entries when an old request is retried", async () => {
    const request = input({ date: "2026-07-01" });
    const saved = await a.run("log_food", request);
    await a.run("delete_entry", { id: saved.entry.id });
    await expect(a.run("log_food", request)).rejects.toMatchObject({
      code: "entry_deleted",
    });
    await expect(
      a.run("update_entry", {
        id: saved.entry.id,
        date: "2026-07-01",
        meal: "lunch",
        notes: "",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(
      (await a.run("get_stats", { start: "2026-07-01", end: "2026-07-01" }))
        .entries,
    ).toEqual([]);
  });
  it("rolls back logging when a dependent preference mutation fails", async () => {
    await expect(
      a.run("log_food", input({ query: "!!!", date: "2026-07-02" })),
    ).rejects.toMatchObject({ code: "invalid_query" });
    expect(
      (await a.run("get_stats", { start: "2026-07-02", end: "2026-07-02" }))
        .entries,
    ).toEqual([]);
  });
  it("serializes a product deletion against creating a recipe that uses it", async () => {
    const product = await a.run("save_product", {
      product: pInput("Concurrent product"),
    });
    const outcomes = await Promise.allSettled([
      a.run("save_dish", {
        dish: {
          name: "Concurrent dish",
          ingredients: [{ productId: product.id, amount: 100, unit: "g" }],
          servings: 1,
        },
      }),
      a.run("delete_product", { id: product.id }),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const dishes = await a.run("list_dishes", {});
    if (dishes.some((d: Dish) => d.name === "Concurrent dish"))
      expect(await a.get("products", product.id)).toBeDefined();
  });
  it("supports recipes, yield, meal-specific overrides and cooked weights", async () => {
    const dish = (await a.run("save_dish", {
      dish: {
        name: "Oat bowl",
        ingredients: [{ productId: p.id, amount: 100, unit: "g" }],
        servings: 2,
        cookedWeight: 300,
      },
    })) as Dish;
    const preview = await a.run("preview_dish", {
      dish: (({ id, updatedAt, ...rest }) => rest)(dish),
    });
    expect(preview.perServing.calories).toBe(200);
    const log = (extra: object) =>
      a.run("log_food", {
        dishId: dish.id,
        amount: 1,
        unit: "serving",
        date: "2026-09-21",
        idempotencyKey: randomUUID(),
        ...extra,
      });
    expect((await log({})).entry.nutrients.calories).toBe(200);
    expect(
      (await log({ unit: "g", amount: 150 })).entry.nutrients.calories,
    ).toBe(200);
    expect(
      (
        await log({
          ingredients: [{ productId: p.id, amount: 200, unit: "g" }],
        })
      ).entry.nutrients.calories,
    ).toBe(400);
    expect((await a.run("list_dishes", {}))[0].ingredients[0].amount).toBe(100);
    await expect(log({ unit: "piece" })).rejects.toMatchObject({
      code: "clarification_required",
    });
    await expect(
      log({
        unit: "g",
        amount: 100,
        ingredients: [{ productId: p.id, amount: 200, unit: "g" }],
      }),
    ).rejects.toThrow("servings");
    await expect(b.run("delete_dish", { id: dish.id })).rejects.toThrow();
    await expect(a.run("delete_product", { id: p.id })).rejects.toMatchObject({
      code: "in_use",
    });
    await a.run("delete_dish", { id: dish.id });
  });
  it("supports local timezone and US preferences", async () => {
    await expect(
      a.run("update_profile", { timezone: "Wrong/Zone", unitSystem: "us" }),
    ).rejects.toThrow("timezone");
    expect(
      await a.run("update_profile", {
        timezone: "Pacific/Kiritimati",
        unitSystem: "us",
      }),
    ).toMatchObject({ timezone: "Pacific/Kiritimati", unitSystem: "us" });
    expect(await a.run("get_profile", {})).toHaveProperty("today");
  });
});
describe("agent food resolution", () => {
  it("corrects only the entry snapshot, rejects stale edits, and preserves retry identity", async () => {
    const original = input({ idempotencyKey: "snapshot-correction-test" });
    const logged = await a.run("log_food", original);
    const correction = {
      id: logged.entry.id,
      date: original.date,
      meal: "lunch",
      notes: "manual correction",
      expectedRevision: 0,
      name: "Corrected bowl",
      amount: 2,
      unit: "serving",
      items: [
        { name: "Oats", grams: 75, nutrients: { calories: 250, protein: 12 } },
        { name: "Fruit", grams: 30, nutrients: { calories: 50, carbs: 10 } },
      ],
    };
    await expect(b.run("update_entry", correction)).rejects.toMatchObject({
      code: "not_found",
    });
    const updated = await a.run("update_entry", correction);
    expect(updated).toMatchObject({
      id: logged.entry.id,
      revision: 1,
      name: "Corrected bowl",
      amount: 2,
      nutrients: { calories: 300, protein: 12, carbs: 10 },
    });
    expect(updated.nutrients.fat).toBeUndefined();
    expect(
      (await a.run("list_products", {})).find((x: Product) => x.id === p.id),
    ).toMatchObject({ nutrients: p.nutrients });
    expect(await a.run("log_food", original)).toMatchObject({
      replayed: true,
      entry: { id: logged.entry.id, revision: 1 },
    });
    await expect(a.run("update_entry", correction)).rejects.toMatchObject({
      code: "entry_conflict",
    });
    await expect(
      a.run("update_entry", { ...correction, expectedRevision: 1, items: [] }),
    ).rejects.toMatchObject({ code: "clarification_required" });
    await expect(
      a.run("update_entry", {
        ...correction,
        expectedRevision: 1,
        items: [{ name: "Invalid", grams: 1, nutrients: { calories: -1 } }],
      }),
    ).rejects.toMatchObject({ code: "clarification_required" });
    const concurrent = await Promise.allSettled([
      a.run("update_entry", {
        ...correction,
        expectedRevision: 1,
        notes: "first",
      }),
      a.run("update_entry", {
        ...correction,
        expectedRevision: 1,
        notes: "second",
      }),
    ]);
    expect(concurrent.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(concurrent.filter((x) => x.status === "rejected")).toHaveLength(1);
    await a.run("delete_entry", { id: logged.entry.id });
    await expect(
      a.run("update_entry", { ...correction, expectedRevision: 2 }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
  it("broadens exact and remembered matches without forgetting the choice", async () => {
    await a.run("remember_choice", {
      query: "morning staple",
      productId: p.id,
    });
    for (const query of ["Rolled oats", "morning staple"]) {
      provider.mockClear();
      expect((await a.run("search_products", { query })).status).toBe(
        "matched",
      );
      expect(provider).toHaveBeenCalledWith(database, query);
      provider.mockClear();
      const resolved = await a.run("resolve_food", {
        query,
        amount: 10,
        unit: "g",
      });
      expect(resolved).toMatchObject({
        status: "ready",
        preferredProductId: p.id,
        requiresProductConfirmation: false,
      });
      expect(provider).not.toHaveBeenCalled();
      const result = await a.run("search_products", { query, broaden: true });
      expect(provider).toHaveBeenCalledWith(database, query);
      expect(result.status).toBe("choose");
      expect(result).toMatchObject({
        preferredProductId: p.id,
        requiresProductConfirmation: true,
      });
      expect(result.candidates[0].id).toBe(p.id);
      expect(
        result.candidates.some((x: Product) => x.name === "External oats"),
      ).toBe(true);
      expect((await a.run("search_products", { query })).status).toBe(
        "matched",
      );
    }
  });
  it("matches exact local names; asks for amount; computes ready response", async () => {
    expect(
      (await a.run("search_products", { query: "Rolled oats" })).status,
    ).toBe("matched");
    expect(
      (await a.run("resolve_food", { query: "Rolled oats" })).missing,
    ).toEqual(["amount", "unit"]);
    const result = await a.run("resolve_food", {
      query: "Rolled oats",
      amount: 1,
      unit: "cup",
    });
    expect(result.status).toBe("ready");
    expect(result.nutrients.calories).toBe(320);
  });
  it("returns alternatives while making confirmed identity explicit", async () => {
    const alternative = await a.run("save_product", {
      product: pInput("Sweet small rolled oats"),
    });
    const result = await a.run("search_products", { query: "Rolled oats" });
    expect(result).toMatchObject({
      status: "matched",
      preferredProductId: p.id,
      matchType: "exact_saved",
      requiresProductConfirmation: false,
    });
    expect(result.candidates.map((x: Product) => x.id)).toContain(
      alternative.id,
    );
    expect(
      result.candidates.some((x: Product) => x.name === "External oats"),
    ).toBe(true);
    await a.run("remember_choice", { query: "my oats", productId: p.id });
    expect(await a.run("resolve_food", { query: "my oats" })).toMatchObject({
      status: "clarification_required",
      preferredProductId: p.id,
      matchType: "confirmed_alias",
      requiresProductConfirmation: false,
      missing: ["amount", "unit"],
    });
    expect(
      await a.run("search_products", { query: "sweet small my oats" }),
    ).toMatchObject({
      status: "choose",
      preferredProductId: null,
      matchType: "none",
      requiresProductConfirmation: true,
    });
    expect(
      await b.run("search_products", { query: "my oats", external: false }),
    ).toMatchObject({
      preferredProductId: null,
      matchType: "none",
      requiresProductConfirmation: true,
    });
  });
  it("puts a confirmed alias ahead of conflicting exact saved names", async () => {
    await a.run("save_product", { product: pInput("Rolled oats") });
    await a.run("remember_choice", { query: "Rolled oats", productId: p.id });
    const result = await a.run("search_products", { query: "Rolled oats" });
    expect(result).toMatchObject({
      preferredProductId: p.id,
      matchType: "confirmed_alias",
      requiresProductConfirmation: false,
    });
    expect(result.candidates[0].id).toBe(p.id);
    expect(
      result.candidates.filter((x: Product) => x.id === p.id),
    ).toHaveLength(1);
    await expect(
      a.run("resolve_food", {
        query: "Rolled oats",
        amount: 1,
        unit: "piece",
        portionLabel: "small",
      }),
    ).rejects.toMatchObject({ code: "clarification_required" });
  });
  it("returns at most five choices and remembers only confirmed aliases", async () => {
    for (let i = 0; i < 6; i++)
      await a.run("save_product", { product: pInput(`Cereal ${i}`) });
    const result = await a.run("search_products", { query: "cereal" });
    expect(result.status).toBe("choose");
    expect(result.candidates).toHaveLength(5);
    await a.run("remember_choice", { query: "my breakfast", productId: p.id });
    expect(
      (
        await a.run("resolve_food", {
          query: "my breakfast",
          amount: 10,
          unit: "g",
        })
      ).candidates[0].id,
    ).toBe(p.id);
    expect(
      (
        await b.run("search_products", {
          query: "my breakfast",
          external: false,
        })
      ).status,
    ).toBe("not_found");
    await expect(
      a.run("remember_choice", { query: "!!!", productId: p.id }),
    ).rejects.toThrow();
  });
  it("does not auto-pick duplicate names or external candidates", async () => {
    await a.run("save_product", { product: pInput("Duplicate") });
    await a.run("save_product", { product: pInput("Duplicate") });
    expect(
      (await a.run("search_products", { query: "Duplicate" })).status,
    ).toBe("choose");
    const result = await a.run("resolve_food", { query: "unusual food" });
    expect(result.status).toBe("choose");
    expect(result.next).toContain("Save external");
    await expect(
      a.run("log_food", input({ productId: result.candidates[0].id })),
    ).rejects.toThrow();
  });
  it("handles provider failure, caches results, and respects rate limits", async () => {
    const mock = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("timeout"));
    const failed = await externalSearch(database, "timeout-query");
    expect(failed.warnings).toHaveLength(1);
    mock.mockResolvedValue(
      new Response(
        JSON.stringify({
          products: [
            {
              product_name: "API food",
              code: "9988",
              nutriments: { "energy-kcal_100g": 12 },
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const found = await externalSearch(database, "api-query");
    expect(found.products[0].name).toBe("API food");
    const calls = mock.mock.calls.length;
    expect(await externalSearch(database, "api-query")).toEqual(found);
    expect(mock.mock.calls.length).toBe(calls);
    mock.mockResolvedValue(new Response("", { status: 429 }));
    expect(
      (await externalSearch(database, "rate-query")).warnings,
    ).toHaveLength(1);
    mock.mockRestore();
  });
});
function pInput(name: string) {
  return {
    name,
    brand: "Test",
    nutrients: { calories: 400, protein: 10 },
    portions: [],
    notes: "",
  };
}
