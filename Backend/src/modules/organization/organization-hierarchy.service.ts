/**
 * Department hierarchy (ORG 1F / 1N): builds the tree from a flat list in memory.
 *
 * The caller loads the company's departments in one query (minimal projection); this module
 * links them by parentDepartmentId without touching the database. Safe against bad data:
 * a node whose parent is missing, outside the visible set, or part of a cycle becomes a root,
 * and depth is bounded by the number of nodes.
 */
import type { DepartmentCounts, DepartmentHierarchyNode, DepartmentLeadershipSummary, DepartmentStatus } from './department.types';

export interface HierarchyInput {
    id: string;
    name: string;
    code: string | null;
    status: DepartmentStatus;
    parentDepartmentId: string | null;
    sortOrder: number;
    normalizedName?: string;
}

const compareNodes = (a: HierarchyInput, b: HierarchyInput) =>
    a.sortOrder - b.sortOrder || (a.normalizedName ?? a.name.toLowerCase()).localeCompare(b.normalizedName ?? b.name.toLowerCase()) || a.id.localeCompare(b.id);

export class OrganizationHierarchyService {
    /**
     * @param nodes   departments the caller may see (others are left out; their children become roots)
     * @param counts  aggregate counts per department id, or null to send none
     */
    static build(nodes: HierarchyInput[], counts: Map<string, DepartmentCounts> | null = null, leadership: Map<string, DepartmentLeadershipSummary> | null = null): { roots: DepartmentHierarchyNode[]; maxDepth: number } {
        const byId = new Map(nodes.map((n) => [n.id, n]));
        const childrenOf = new Map<string, HierarchyInput[]>();
        const roots: HierarchyInput[] = [];

        // A node is attached to its parent only if the chain upward ends at a root without
        // revisiting a node (no cycle) and every parent on it is visible.
        const attachable = (node: HierarchyInput): boolean => {
            const seen = new Set<string>([node.id]);
            let current = node.parentDepartmentId;
            for (let steps = 0; current && steps <= nodes.length; steps++) {
                if (seen.has(current) || !byId.has(current)) return false;
                seen.add(current);
                current = byId.get(current)!.parentDepartmentId;
            }
            return true;
        };

        for (const node of nodes) {
            if (node.parentDepartmentId && byId.has(node.parentDepartmentId) && attachable(node)) {
                const list = childrenOf.get(node.parentDepartmentId) ?? [];
                list.push(node);
                childrenOf.set(node.parentDepartmentId, list);
            } else {
                roots.push(node);
            }
        }

        let maxDepth = 0;
        const toNode = (input: HierarchyInput, depth: number, path: Set<string>): DepartmentHierarchyNode => {
            maxDepth = Math.max(maxDepth, depth);
            const nextPath = new Set(path).add(input.id);
            const children = (childrenOf.get(input.id) ?? [])
                .filter((child) => !nextPath.has(child.id))
                .sort(compareNodes)
                .map((child) => toNode(child, depth + 1, nextPath));
            return {
                id: input.id,
                name: input.name,
                code: input.code,
                status: input.status,
                parentDepartmentId: input.parentDepartmentId,
                depth,
                sortOrder: input.sortOrder,
                counts: counts ? counts.get(input.id) ?? { activeMembers: 0, teams: 0, subdepartments: 0 } : null,
                // ORG 3: only when asked for (Company Admins); absent otherwise.
                ...(leadership ? { leadership: leadership.get(input.id) ?? null } : {}),
                children,
            };
        };
        return { roots: roots.sort(compareNodes).map((root) => toNode(root, 0, new Set())), maxDepth };
    }

    /** Ancestors of `id`, root first, from already loaded links (bounded). */
    static pathTo<T extends { id: string; parentDepartmentId: string | null }>(id: string, byId: Map<string, T>): T[] {
        const path: T[] = [];
        const seen = new Set<string>([id]);
        let current = byId.get(id)?.parentDepartmentId ?? null;
        for (let steps = 0; current && steps <= byId.size; steps++) {
            const node = byId.get(current);
            if (!node || seen.has(current)) break;
            seen.add(current);
            path.unshift(node);
            current = node.parentDepartmentId;
        }
        return path;
    }
}

export default OrganizationHierarchyService;
