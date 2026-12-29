/**
 * For tests that stub authorization (a mocked ProjectService.canAccessProject that always
 * allows, a mocked auth middleware) and mock the database: the task-write rule answers
 * "allowed" there too, so they keep testing what they test in every rule mode.
 *
 * The rule itself is tested against a real database in tests/access-task-write.*.test.ts.
 *
 *   vi.mock('../src/modules/access-control/task-access.service', async (importOriginal) =>
 *       (await import('./helpers/allow-task-access')).allowTaskAccess(importOriginal));
 */
export async function allowTaskAccess(importOriginal: () => Promise<any>) {
    const actual = await importOriginal();
    const Real = actual.TaskAccessService;
    class Allowed extends Real {
        static async check(): Promise<void> {}
        static async capabilitiesFor(user: any, _project: unknown, tasks: any[]) {
            return tasks.map((task) => Real.todayCapabilities(user, task));
        }
        static async mayCreate(_user: unknown, _project: unknown, today: boolean) {
            return today;
        }
    }
    return { ...actual, TaskAccessService: Allowed, default: Allowed };
}
