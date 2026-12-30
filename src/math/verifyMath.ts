// Zero-LLM, zero-eval(), sandboxed deterministic math & engineering equation verification engine.
// Pure recursive-descent AST parser + evaluator + SI/US engineering unit converter.

export interface MathStepInput {
  label: string;
  expr: string;
  claimed?: number;
}

export interface MathStepResult {
  label: string;
  expr: string;
  computed: number;
  claimed?: number;
  ok: boolean;
  abs_error?: number;
  rel_error?: number;
}

export interface UnitConversionInput {
  value: number;
  from: string;
  to: string;
}

export interface UnitConversionResult {
  ok: boolean;
  value: number;
  from: string;
  to: string;
  dimension?: string;
  converted?: number;
  error?: string;
}

export interface VerifyMathInput {
  expression?: string;
  variables?: Record<string, number>;
  expected?: number;
  tolerance?: number;
  steps?: MathStepInput[];
  convert?: UnitConversionInput;
}

export interface VerifyMathResult {
  ok: boolean;
  computed?: number;
  expected?: number;
  abs_error?: number;
  rel_error?: number;
  step_results?: MathStepResult[];
  conversion?: UnitConversionResult;
  error?: string;
}

const MAX_EXPR_LEN = 1024;
const MAX_TOKENS = 256;
const MAX_DEPTH = 48;

const CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
  g: 9.80665,
};

const FUNCTIONS: Record<string, { minArgs: number; maxArgs: number; fn: (...args: number[]) => number }> = {
  sin: { minArgs: 1, maxArgs: 1, fn: (x) => Math.sin(x) },
  cos: { minArgs: 1, maxArgs: 1, fn: (x) => Math.cos(x) },
  tan: { minArgs: 1, maxArgs: 1, fn: (x) => Math.tan(x) },
  asin: { minArgs: 1, maxArgs: 1, fn: (x) => Math.asin(x) },
  acos: { minArgs: 1, maxArgs: 1, fn: (x) => Math.acos(x) },
  atan: { minArgs: 1, maxArgs: 1, fn: (x) => Math.atan(x) },
  atan2: { minArgs: 2, maxArgs: 2, fn: (y, x) => Math.atan2(y, x) },
  deg: { minArgs: 1, maxArgs: 1, fn: (r) => (r * 180) / Math.PI },
  rad: { minArgs: 1, maxArgs: 1, fn: (d) => (d * Math.PI) / 180 },
  ln: { minArgs: 1, maxArgs: 1, fn: (x) => Math.log(x) },
  log10: { minArgs: 1, maxArgs: 1, fn: (x) => Math.log10(x) },
  log: { minArgs: 1, maxArgs: 2, fn: (x, base) => (base === undefined ? Math.log(x) : Math.log(x) / Math.log(base)) },
  exp: { minArgs: 1, maxArgs: 1, fn: (x) => Math.exp(x) },
  sqrt: { minArgs: 1, maxArgs: 1, fn: (x) => Math.sqrt(x) },
  abs: { minArgs: 1, maxArgs: 1, fn: (x) => Math.abs(x) },
  pow: { minArgs: 2, maxArgs: 2, fn: (a, b) => Math.pow(a, b) },
  min: { minArgs: 1, maxArgs: 16, fn: (...xs) => Math.min(...xs) },
  max: { minArgs: 1, maxArgs: 16, fn: (...xs) => Math.max(...xs) },
  floor: { minArgs: 1, maxArgs: 1, fn: (x) => Math.floor(x) },
  ceil: { minArgs: 1, maxArgs: 1, fn: (x) => Math.ceil(x) },
  round: { minArgs: 1, maxArgs: 2, fn: (x, d = 0) => { const f = 10 ** Math.trunc(d); return Math.round(x * f) / f; } },
};

// Base units: length=m, force=N, stress=Pa, mass=kg, time=s, angle=rad
const UNITS: Record<string, { dim: string; factor: number }> = {
  // Length (base: m)
  mm: { dim: "length", factor: 1e-3 },
  cm: { dim: "length", factor: 1e-2 },
  m: { dim: "length", factor: 1 },
  km: { dim: "length", factor: 1e3 },
  in: { dim: "length", factor: 0.0254 },
  ft: { dim: "length", factor: 0.3048 },
  // Force (base: N)
  N: { dim: "force", factor: 1 },
  kN: { dim: "force", factor: 1e3 },
  MN: { dim: "force", factor: 1e6 },
  lbf: { dim: "force", factor: 4.4482216152605 },
  kip: { dim: "force", factor: 4448.2216152605 },
  // Pressure / Stress (base: Pa)
  Pa: { dim: "pressure", factor: 1 },
  kPa: { dim: "pressure", factor: 1e3 },
  MPa: { dim: "pressure", factor: 1e6 },
  GPa: { dim: "pressure", factor: 1e9 },
  psi: { dim: "pressure", factor: 6894.757293168361 },
  ksi: { dim: "pressure", factor: 6894757.293168361 },
  // Mass (base: kg)
  g: { dim: "mass", factor: 1e-3 },
  kg: { dim: "mass", factor: 1 },
  lb: { dim: "mass", factor: 0.45359237 },
  // Time (base: s)
  s: { dim: "time", factor: 1 },
  min: { dim: "time", factor: 60 },
  hr: { dim: "time", factor: 3600 },
  // Angle (base: rad)
  rad: { dim: "angle", factor: 1 },
  deg: { dim: "angle", factor: Math.PI / 180 },
};

const UNIT_CASE_MAP = new Map<string, string>(Object.keys(UNITS).map((u) => [u.toLowerCase(), u]));

function resolveUnit(raw: string): { canonical: string; dim: string; factor: number } | null {
  const clean = raw.trim();
  if (Object.hasOwn(UNITS, clean)) return { canonical: clean, ...UNITS[clean]! };
  // Preserve exact case distinction for N vs n, MPa vs mPa, etc. when possible; fallback only for unambiguous units.
  const lower = clean.toLowerCase();
  const mapped = UNIT_CASE_MAP.get(lower);
  if (mapped && Object.hasOwn(UNITS, mapped)) return { canonical: mapped, ...UNITS[mapped]! };
  return null;
}

export function convertUnit(input: UnitConversionInput): UnitConversionResult {
  if (typeof input.value !== "number" || !Number.isFinite(input.value)) {
    return { ok: false, value: input.value, from: input.from, to: input.to, error: "Input value must be a finite number." };
  }
  const from = resolveUnit(input.from);
  const to = resolveUnit(input.to);
  if (!from) return { ok: false, value: input.value, from: input.from, to: input.to, error: `Unknown unit "${input.from}".` };
  if (!to) return { ok: false, value: input.value, from: input.from, to: input.to, error: `Unknown unit "${input.to}".` };
  if (from.dim !== to.dim) {
    return {
      ok: false,
      value: input.value,
      from: from.canonical,
      to: to.canonical,
      error: `Dimensional mismatch: cannot convert ${from.canonical} (${from.dim}) to ${to.canonical} (${to.dim}).`,
    };
  }
  const converted = (input.value * from.factor) / to.factor;
  return {
    ok: true,
    value: input.value,
    from: from.canonical,
    to: to.canonical,
    dimension: from.dim,
    converted,
  };
}

type Token =
  | { type: "num"; value: number }
  | { type: "id"; value: string }
  | { type: "op"; value: "+" | "-" | "*" | "/" | "^" }
  | { type: "lparen" }
  | { type: "rparen" }
  | { type: "comma" };

function tokenize(expr: string): Token[] {
  if (expr.length > MAX_EXPR_LEN) throw new Error(`Expression exceeds max length (${MAX_EXPR_LEN}).`);
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (tokens.length >= MAX_TOKENS) throw new Error(`Expression exceeds max token count (${MAX_TOKENS}).`);

    // Number literal (supports decimals and scientific notation e.g. 1.5e-3)
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < expr.length && /[0-9]/.test(expr[i + 1]!))) {
      const start = i;
      let sawDot = false;
      while (i < expr.length && (/[0-9]/.test(expr[i]!) || (expr[i] === "." && !sawDot))) {
        if (expr[i] === ".") sawDot = true;
        i++;
      }
      if (i < expr.length && (expr[i] === "e" || expr[i] === "E")) {
        const expStart = i;
        i++;
        if (i < expr.length && (expr[i] === "+" || expr[i] === "-")) i++;
        const digitsStart = i;
        while (i < expr.length && /[0-9]/.test(expr[i]!)) i++;
        if (i === digitsStart) i = expStart; // not scientific notation, rewind
      }
      const num = Number(expr.slice(start, i));
      if (!Number.isFinite(num)) throw new Error(`Invalid number literal: "${expr.slice(start, i)}".`);
      tokens.push({ type: "num", value: num });
      continue;
    }

    // Identifier (variable, constant, or function name)
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < expr.length && /[A-Za-z0-9_]/.test(expr[i]!)) i++;
      tokens.push({ type: "id", value: expr.slice(start, i) });
      continue;
    }

    // Power operator `**` alias for `^`
    if (ch === "*" && expr[i + 1] === "*") {
      tokens.push({ type: "op", value: "^" });
      i += 2;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^") {
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }
    if (ch === "(") { tokens.push({ type: "lparen" }); i++; continue; }
    if (ch === ")") { tokens.push({ type: "rparen" }); i++; continue; }
    if (ch === ",") { tokens.push({ type: "comma" }); i++; continue; }

    throw new Error(`Disallowed character "${ch}" at position ${i}.`);
  }
  return tokens;
}

export function evaluateExpression(expr: string, variables: Record<string, number> = {}): number {
  const tokens = tokenize(expr);
  if (!tokens.length) throw new Error("Expression is empty.");

  // Validate variable values
  const vars = new Map<string, number>();
  for (const [k, v] of Object.entries(variables)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Invalid variable name "${k}".`);
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`Variable "${k}" must be a finite number.`);
    vars.set(k, v);
  }

  let pos = 0;
  let depth = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  const enter = () => {
    depth++;
    if (depth > MAX_DEPTH) throw new Error(`Expression nesting exceeds max depth (${MAX_DEPTH}).`);
  };
  const leave = () => { depth--; };

  // Grammar:
  // expr   -> term (('+' | '-') term)*
  // term   -> unary (('*' | '/') unary)*
  // unary  -> ('+' | '-') unary | power
  // power  -> primary ('^' unary)?       (right-associative)
  // primary -> num | id '(' args ')' | id | '(' expr ')'

  function parseExpr(): number {
    enter();
    try {
      let left = parseTerm();
      while (true) {
        const t = peek();
        if (t?.type === "op" && (t.value === "+" || t.value === "-")) {
          next();
          const right = parseTerm();
          left = t.value === "+" ? left + right : left - right;
        } else {
          break;
        }
      }
      return left;
    } finally {
      leave();
    }
  }

  function parseTerm(): number {
    let left = parseUnary();
    while (true) {
      const t = peek();
      if (t?.type === "op" && (t.value === "*" || t.value === "/")) {
        next();
        const right = parseUnary();
        if (t.value === "/") {
          if (right === 0) throw new Error("Division by zero.");
          left = left / right;
        } else {
          left = left * right;
        }
      } else {
        break;
      }
    }
    return left;
  }

  function parseUnary(): number {
    const t = peek();
    if (t?.type === "op" && (t.value === "+" || t.value === "-")) {
      next();
      const v = parseUnary();
      return t.value === "-" ? -v : v;
    }
    return parsePower();
  }

  function parsePower(): number {
    const base = parsePrimary();
    const t = peek();
    if (t?.type === "op" && t.value === "^") {
      next();
      const exp = parseUnary();
      return Math.pow(base, exp);
    }
    return base;
  }

  function parsePrimary(): number {
    const t = next();
    if (!t) throw new Error("Unexpected end of expression.");
    if (t.type === "num") return t.value;
    if (t.type === "lparen") {
      const v = parseExpr();
      const close = next();
      if (close?.type !== "rparen") throw new Error("Missing closing parenthesis ')'.");
      return v;
    }
    if (t.type === "id") {
      // Function call?
      if (peek()?.type === "lparen") {
        const fnDef = Object.hasOwn(FUNCTIONS, t.value.toLowerCase()) ? FUNCTIONS[t.value.toLowerCase()]! : undefined;
        if (!fnDef) throw new Error(`Unknown function "${t.value}".`);
        next(); // consume '('
        const args: number[] = [];
        if (peek()?.type !== "rparen") {
          args.push(parseExpr());
          while (peek()?.type === "comma") {
            next();
            args.push(parseExpr());
          }
        }
        const close = next();
        if (close?.type !== "rparen") throw new Error(`Missing ')' in call to ${t.value}().`);
        if (args.length < fnDef.minArgs || args.length > fnDef.maxArgs) {
          throw new Error(`Function ${t.value}() expects ${fnDef.minArgs}..${fnDef.maxArgs} argument(s), got ${args.length}.`);
        }
        const res = fnDef.fn(...args);
        if (!Number.isFinite(res)) throw new Error(`Function ${t.value}() produced a non-finite result.`);
        return res;
      }
      // Variable overrides constant if explicitly provided
      if (vars.has(t.value)) return vars.get(t.value)!;
      const lower = t.value.toLowerCase();
      if (Object.hasOwn(CONSTANTS, lower)) return CONSTANTS[lower]!;
      throw new Error(`Unknown variable or constant "${t.value}".`);
    }
    throw new Error(`Unexpected token "${t.type}".`);
  }

  const result = parseExpr();
  if (pos !== tokens.length) {
    throw new Error(`Unexpected trailing token at index ${pos}.`);
  }
  if (!Number.isFinite(result)) {
    throw new Error("Expression evaluated to a non-finite number (NaN/Infinity).");
  }
  return result;
}

function checkClose(computed: number, expected: number, tolerance: number): { ok: boolean; abs_error: number; rel_error: number } {
  const abs_error = Math.abs(computed - expected);
  const rel_error = expected === 0 ? abs_error : abs_error / Math.abs(expected);
  const ok = abs_error <= tolerance || rel_error <= tolerance;
  return { ok, abs_error, rel_error };
}

export function verifyMath(input: VerifyMathInput): VerifyMathResult {
  const tolerance = typeof input.tolerance === "number" && input.tolerance >= 0 ? input.tolerance : 1e-6;
  const scope: Record<string, number> = { ...(input.variables ?? {}) };

  try {
    let conversion: UnitConversionResult | undefined;
    if (input.convert) {
      conversion = convertUnit(input.convert);
      if (!conversion.ok) {
        return { ok: false, conversion, error: conversion.error };
      }
    }

    let stepResults: MathStepResult[] | undefined;
    let allStepsOk = true;
    if (input.steps && input.steps.length > 0) {
      stepResults = [];
      for (const step of input.steps) {
        const computed = evaluateExpression(step.expr, scope);
        // Bind valid identifier labels into scope for chained multi-step derivations
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(step.label)) {
          scope[step.label] = computed;
        }
        if (typeof step.claimed === "number") {
          const cmp = checkClose(computed, step.claimed, tolerance);
          if (!cmp.ok) allStepsOk = false;
          stepResults.push({
            label: step.label,
            expr: step.expr,
            computed,
            claimed: step.claimed,
            ok: cmp.ok,
            abs_error: cmp.abs_error,
            rel_error: cmp.rel_error,
          });
        } else {
          stepResults.push({ label: step.label, expr: step.expr, computed, ok: true });
        }
      }
    }

    let computed: number | undefined;
    let abs_error: number | undefined;
    let rel_error: number | undefined;
    let exprOk = true;
    if (input.expression) {
      computed = evaluateExpression(input.expression, scope);
      if (typeof input.expected === "number") {
        const cmp = checkClose(computed, input.expected, tolerance);
        exprOk = cmp.ok;
        abs_error = cmp.abs_error;
        rel_error = cmp.rel_error;
      }
    } else if (stepResults?.length) {
      computed = stepResults[stepResults.length - 1]!.computed;
      if (typeof input.expected === "number") {
        const cmp = checkClose(computed, input.expected, tolerance);
        exprOk = cmp.ok;
        abs_error = cmp.abs_error;
        rel_error = cmp.rel_error;
      }
    } else if (conversion?.ok) {
      computed = conversion.converted;
    }

    return {
      ok: allStepsOk && exprOk && (conversion ? conversion.ok : true),
      ...(computed !== undefined ? { computed } : {}),
      ...(input.expected !== undefined ? { expected: input.expected } : {}),
      ...(abs_error !== undefined ? { abs_error } : {}),
      ...(rel_error !== undefined ? { rel_error } : {}),
      ...(stepResults ? { step_results: stepResults } : {}),
      ...(conversion ? { conversion } : {}),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
