/** Every route of the API, read from the router source files: method, full path and file:line. */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

export interface RouteEntry { method: string; path: string; source: string }
interface RouterFile {
    imports: Record<string, { module: string; name: string }>;
    routers: Set<string>;
    calls: Array<{ on: string; method: string; args: ts.Expression[]; line: number }>;
    defaultExport?: string;
}

const METHODS = new Set(['use', 'get', 'post', 'put', 'patch', 'delete']);

export function readRoutes(entry: string): RouteEntry[] {
    const files = new Map<string, RouterFile>();
    const load = (file: string): RouterFile => {
        const known = files.get(file);
        if (known) return known;
        const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
        const found: RouterFile = { imports: {}, routers: new Set(), calls: [] };
        const visit = (node: ts.Node): void => {
            if (ts.isImportDeclaration(node) && node.importClause && ts.isStringLiteral(node.moduleSpecifier)) {
                const module = node.moduleSpecifier.text;
                if (node.importClause.name) found.imports[node.importClause.name.text] = { module, name: 'default' };
                const named = node.importClause.namedBindings;
                if (named && ts.isNamedImports(named)) {
                    named.elements.forEach((e) => { found.imports[e.name.text] = { module, name: (e.propertyName ?? e.name).text }; });
                }
            }
            if (ts.isVariableDeclaration(node) && node.initializer && /^(express\.)?Router\(/.test(node.initializer.getText())) found.routers.add(node.name.getText());
            if (ts.isExportAssignment(node)) found.defaultExport = node.expression.getText();
            if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && METHODS.has(node.expression.name.text)) {
                found.calls.push({
                    on: node.expression.expression.getText(), method: node.expression.name.text, args: [...node.arguments],
                    line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
                });
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
        files.set(file, found);
        return found;
    };
    const resolve = (from: string, module: string): string | undefined => {
        if (!module.startsWith('.')) return undefined;
        const base = path.resolve(path.dirname(from), module.replace(/\.js$/, ''));
        return [`${base}.ts`, `${base}/index.ts`].find((file) => fs.existsSync(file));
    };
    /** A router by name in a file, followed through re-exports. */
    const routerOf = (file: string, name: string): { file: string; router: string } | undefined => {
        const loaded = load(file);
        if (loaded.routers.has(name)) return { file, router: name };
        const imported = loaded.imports[name];
        const target = imported && resolve(file, imported.module);
        if (!target) return undefined;
        const exported = imported.name === 'default' ? load(target).defaultExport : imported.name;
        return exported ? routerOf(target, exported) : undefined;
    };

    const routes: RouteEntry[] = [];
    const walk = (file: string, router: string, prefix: string, parents: string[]): void => {
        const key = `${file}#${router}`;
        if (parents.includes(key)) return;
        for (const call of load(file).calls.filter((c) => c.on === router)) {
            const [first, ...rest] = call.args;
            const texts = first && ts.isStringLiteralLike(first) ? [first.text]
                : first && ts.isArrayLiteralExpression(first) && first.elements.every(ts.isStringLiteralLike) ? first.elements.map((e) => (e as ts.StringLiteral).text) : null;
            const handlers = texts ? rest : call.args;
            for (const text of texts ?? ['']) {
                const full = `${prefix}${text}`.replace(/\/+$/, '');
                if (call.method !== 'use') {
                    routes.push({ method: call.method, path: full || '/', source: `${path.relative(path.dirname(entry), file).replace(/\\/g, "/")}:${call.line}` });
                    continue;
                }
                for (const handler of handlers) {
                    const child = ts.isIdentifier(handler) ? routerOf(file, handler.text) : undefined;
                    if (child) walk(child.file, child.router, full, [...parents, key]);
                }
            }
        }
    };
    walk(entry, load(entry).defaultExport ?? 'router', '', []);
    return routes;
}
