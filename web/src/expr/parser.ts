import { ExprError, tokenize, type Token } from "./lexer";
import type { Limits } from "./types";

interface Span {
  readonly start: number;
  readonly end: number;
  readonly depth: number;
}

export type BinaryOp = "+" | "-" | "*" | "/" | "%" | "<" | "<=" | ">" | ">=" | "==" | "!=" | "&&" | "||";
export type UnaryOp = "-" | "+" | "!";
export type AssignOp = "=" | "+=" | "-=" | "*=" | "/=";

export type Expr =
  | (Span & { readonly k: "number"; readonly value: number })
  | (Span & { readonly k: "name"; readonly name: string })
  | (Span & { readonly k: "member"; readonly object: Expr; readonly name: string })
  | (Span & { readonly k: "index"; readonly object: Expr; readonly index: Expr })
  | (Span & { readonly k: "call"; readonly callee: string; readonly args: readonly Expr[] })
  | (Span & { readonly k: "unary"; readonly op: UnaryOp; readonly arg: Expr })
  | (Span & { readonly k: "binary"; readonly op: BinaryOp; readonly left: Expr; readonly right: Expr });

export interface LetStmt {
  readonly k: "let";
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly value: Expr;
}

export interface AssignStmt {
  readonly k: "assign";
  readonly op: AssignOp;
  readonly target: Expr;
  readonly value: Expr;
  readonly start: number;
  readonly end: number;
}

export type Stmt = LetStmt | AssignStmt;

export interface StateDecl {
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly value: Expr;
}

export interface Block {
  readonly start: number;
  readonly states: readonly StateDecl[];
  readonly body: readonly Stmt[];
}

export interface EachBlock extends Block {
  readonly kind: string;
  readonly kindStart: number;
  readonly kindEnd: number;
}

export interface Ast {
  readonly states: readonly StateDecl[];
  readonly init: Block | null;
  readonly frame: Block | null;
  readonly each: readonly EachBlock[];
  readonly nodes: number;
}

export const KEYWORDS: ReadonlySet<string> = new Set(["state", "let", "init", "frame", "each", "true", "false", "if"]);

const PRECEDENCE: ReadonlyMap<string, number> = new Map([
  ["||", 1],
  ["&&", 2],
  ["==", 3],
  ["!=", 3],
  ["<", 4],
  ["<=", 4],
  [">", 4],
  [">=", 4],
  ["+", 5],
  ["-", 5],
  ["*", 6],
  ["/", 6],
  ["%", 6],
]);

const ASSIGN_OPS: ReadonlySet<string> = new Set(["=", "+=", "-=", "*=", "/="]);

type ExprShape = Expr extends infer T ? (T extends Expr ? Omit<T, "depth"> : never) : never;

class Parser {
  private readonly tokens: readonly Token[];
  private readonly limits: Limits;
  private pos = 0;
  private recursion = 0;
  private nesting = 0;
  nodes = 0;

  constructor(tokens: readonly Token[], limits: Limits) {
    this.tokens = tokens;
    this.limits = limits;
  }

  private peek(ahead = 0): Token {
    const index = Math.min(this.pos + ahead, this.tokens.length - 1);
    return this.tokens[index] as Token;
  }

  private next(): Token {
    const token = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos++;
    return token;
  }

  private at(text: string): boolean {
    const token = this.peek();
    return (token.kind === "punct" || token.kind === "ident") && token.text === text;
  }

  private fail(message: string, token: Token = this.peek()): never {
    throw new ExprError(message, token.start, token.end - token.start);
  }

  private describe(token: Token): string {
    return token.kind === "eof" ? "end of input" : `'${token.text}'`;
  }

  private expect(text: string): Token {
    if (!this.at(text)) this.fail(`expected '${text}' but found ${this.describe(this.peek())}`);
    return this.next();
  }

  private ident(what: string): Token {
    const token = this.peek();
    if (token.kind !== "ident") this.fail(`expected ${what} but found ${this.describe(token)}`);
    return this.next();
  }

  private node(shape: ExprShape, ...children: Expr[]): Expr {
    this.nodes++;
    if (this.nodes > this.limits.maxNodes) {
      throw new ExprError(`program is too large (more than ${this.limits.maxNodes} nodes)`, shape.start);
    }
    let depth = 1;
    for (const child of children) depth = Math.max(depth, child.depth + 1);
    if (depth > this.limits.maxDepth) {
      throw new ExprError(
        `expression is nested too deeply (limit ${this.limits.maxDepth})`,
        shape.start,
        shape.end - shape.start,
      );
    }
    return { ...shape, depth } as Expr;
  }

  private enter(): void {
    this.recursion++;
    if (this.recursion > this.limits.maxDepth) {
      this.fail(`expression is nested too deeply (limit ${this.limits.maxDepth})`);
    }
  }

  private leave(): void {
    this.recursion--;
  }

  program(): Ast {
    const states: StateDecl[] = [];
    let init: Block | null = null;
    let frame: Block | null = null;
    const each: EachBlock[] = [];
    while (this.peek().kind !== "eof") {
      const token = this.peek();
      if (this.at("state")) {
        states.push(this.state());
        this.endStatement();
      } else if (this.at("init") || this.at("frame")) {
        this.next();
        if ((token.text === "init" ? init : frame) !== null) this.fail(`duplicate '${token.text}' block`, token);
        const block = this.block(false);
        if (token.text === "init") init = block;
        else frame = block;
      } else if (this.at("each")) {
        this.next();
        const kind = this.ident("an element kind after 'each'");
        if (each.some((b) => b.kind === kind.text)) this.fail(`duplicate 'each ${kind.text}' block`, kind);
        const block = this.block(true);
        each.push({ ...block, kind: kind.text, kindStart: kind.start, kindEnd: kind.end });
      } else {
        this.fail(`expected 'state', 'init', 'frame' or 'each' but found ${this.describe(token)}`);
      }
    }
    return { states, init, frame, each, nodes: this.nodes };
  }

  private state(): StateDecl {
    this.expect("state");
    const name = this.declName();
    this.expect("=");
    const value = this.expr();
    return { name: name.text, start: name.start, end: name.end, value };
  }

  private declName(): Token {
    const token = this.ident("a name");
    if (KEYWORDS.has(token.text)) this.fail(`'${token.text}' is a reserved word`, token);
    return token;
  }

  private block(allowState: boolean): Block {
    const open = this.expect("{");
    const states: StateDecl[] = [];
    const body: Stmt[] = [];
    while (!this.at("}")) {
      if (this.peek().kind === "eof") this.fail("missing '}' to close the block", open);
      if (this.at("state")) {
        if (!allowState) this.fail("state is declared at the top level or at the start of an 'each' block");
        if (body.length > 0) this.fail("state must be declared before the other statements of an 'each' block");
        states.push(this.state());
      } else {
        body.push(this.statement());
      }
      this.endStatement();
    }
    this.expect("}");
    return { start: open.start, states, body };
  }

  private endStatement(): void {
    if (this.at(";")) {
      this.next();
      return;
    }
    const token = this.peek();
    if (this.at("}") || token.kind === "eof" || token.newline) return;
    this.fail(`expected ';' or a new line but found ${this.describe(token)}`);
  }

  private statement(): Stmt {
    const first = this.peek();
    if (this.at("let")) {
      this.next();
      const name = this.declName();
      this.expect("=");
      const value = this.expr();
      return { k: "let", name: name.text, start: name.start, end: name.end, value };
    }
    const target = this.expr();
    const op = this.peek();
    if (op.kind !== "punct" || !ASSIGN_OPS.has(op.text)) {
      this.fail(`expected an assignment such as 'name = value' but found ${this.describe(op)}`);
    }
    if (!isPath(target)) this.fail("only names can be assigned", first);
    this.next();
    const value = this.expr();
    return { k: "assign", op: op.text as AssignOp, target, value, start: target.start, end: target.end };
  }

  expr(minPrecedence = 0): Expr {
    this.enter();
    let left = this.unary();
    for (;;) {
      const token = this.peek();
      if (token.kind !== "punct") break;
      const precedence = PRECEDENCE.get(token.text);
      if (precedence === undefined || precedence < minPrecedence) break;
      if (token.newline && this.nesting === 0) break;
      this.next();
      const right = this.expr(precedence + 1);
      left = this.node(
        { k: "binary", op: token.text as BinaryOp, left, right, start: left.start, end: right.end },
        left,
        right,
      );
    }
    this.leave();
    return left;
  }

  private unary(): Expr {
    const token = this.peek();
    if (token.kind === "punct" && (token.text === "-" || token.text === "+" || token.text === "!")) {
      this.enter();
      this.next();
      const arg = this.unary();
      this.leave();
      return this.node({ k: "unary", op: token.text, arg, start: token.start, end: arg.end }, arg);
    }
    return this.postfix(this.primary());
  }

  private postfix(base: Expr): Expr {
    let expr = base;
    for (;;) {
      const token = this.peek();
      if (token.newline && this.nesting === 0) return expr;
      if (this.at(".")) {
        this.next();
        const name = this.ident("a name after '.'");
        expr = this.node({ k: "member", object: expr, name: name.text, start: expr.start, end: name.end }, expr);
      } else if (this.at("[")) {
        this.next();
        this.nesting++;
        const index = this.expr();
        this.nesting--;
        const close = this.expect("]");
        expr = this.node({ k: "index", object: expr, index, start: expr.start, end: close.end }, expr, index);
      } else if (this.at("(")) {
        this.fail("only built-in functions can be called");
      } else {
        return expr;
      }
    }
  }

  private primary(): Expr {
    const token = this.next();
    if (token.kind === "number") {
      return this.node({ k: "number", value: token.value, start: token.start, end: token.end });
    }
    if (token.kind === "ident") {
      if (token.text === "true" || token.text === "false") {
        return this.node({ k: "number", value: token.text === "true" ? 1 : 0, start: token.start, end: token.end });
      }
      if (this.at("(") && !this.peek().newline) return this.call(token);
      if (KEYWORDS.has(token.text)) this.fail(`unexpected '${token.text}'`, token);
      return this.node({ k: "name", name: token.text, start: token.start, end: token.end });
    }
    if (token.kind === "punct" && token.text === "(") {
      this.nesting++;
      const inner = this.expr();
      this.nesting--;
      this.expect(")");
      return inner;
    }
    return this.fail(`expected a value but found ${this.describe(token)}`, token);
  }

  private call(callee: Token): Expr {
    this.expect("(");
    this.nesting++;
    const args: Expr[] = [];
    if (!this.at(")")) {
      for (;;) {
        args.push(this.expr());
        if (!this.at(",")) break;
        this.next();
      }
    }
    this.nesting--;
    const close = this.expect(")");
    return this.node({ k: "call", callee: callee.text, args, start: callee.start, end: close.end }, ...args);
  }
}

export function isPath(expr: Expr): boolean {
  if (expr.k === "name") return true;
  if (expr.k === "member") return isPath(expr.object);
  return false;
}

export function pathSegments(expr: Expr): string[] | null {
  if (expr.k === "name") return [expr.name];
  if (expr.k === "member") {
    const inner = pathSegments(expr.object);
    if (inner === null) return null;
    inner.push(expr.name);
    return inner;
  }
  return null;
}

export function parse(source: string, limits: Limits): Ast {
  return new Parser(tokenize(source, limits), limits).program();
}
