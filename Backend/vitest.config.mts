import isolated from './vitest.isolated.config.mts';

// `npm test` (also on GitHub) runs isolated too: .env, which names the live services, is never
// read and outside connections are refused. See tests/setup/isolation.setup.ts.
export default isolated;
