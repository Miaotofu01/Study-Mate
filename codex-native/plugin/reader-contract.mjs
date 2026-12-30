// A new upstream route should never silently become available in a local
// session. Keep HTTP method, path and execution policy in the same contract.
export const labRoute = 'POST /api/studymate/lab-run';
export const readerRoutes = [
  'GET /api/studymate/library',
  'GET /api/studymate/poll-version',
  'GET /api/studymate/reference',
  'GET /api/studymate/asset',
  'GET /api/studymate/tasks',
  'GET /api/studymate/status',
  'GET /api/studymate/notes',
  'POST /api/studymate/attempts',
  'POST /api/studymate/annotations',
  'POST /api/studymate/reference',
  'POST /api/studymate/notes',
  'POST /api/studymate/qa/session',
  labRoute,
];
