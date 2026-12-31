import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bindWorker, checkSession, checkWorker } from '../tools/session.mjs';

const director = 'CurrentDirector';
const previousDirector = 'PreviousDirector';
const worker = 'ExampleWorker';
const projectId = 'fake-project-id';
const directorId = 'fake-current-director-id';
const previousId = 'fake-previous-director-id';
const workerId = 'fake-worker-id';

function makeLinks() {
  return {
    projectId,
    directors: { [director]: directorId, [previousDirector]: previousId },
    workers: { [worker]: workerId },
  };
}

// Exact messages ensure the rejected values and configured identifiers are absent.
const errors = {
  session: { message: 'Cannot identify the current session.' },
  configuration: { message: 'Check the project and Director link.' },
  links: { message: 'Empty or duplicate session link.' },
  mismatch: { message: 'The current session does not match the specified Director.' },
};

test('the current Director session matches its own mapping', () => {
  assert.doesNotThrow(() => checkSession(makeLinks(), director, directorId));
});

test('a previous Director and a Worker cannot use the current Director alias', () => {
  const links = makeLinks();
  assert.throws(() => checkSession(links, director, previousId), errors.mismatch);
  assert.throws(() => checkSession(links, director, workerId), errors.mismatch);
});

test('missing or blank current session identifiers are rejected', () => {
  const links = makeLinks();
  assert.throws(() => checkSession(links, director), errors.session);
  assert.throws(() => checkSession(links, director, '   '), errors.session);
});

test('missing project information, maps, or Director mappings are rejected', () => {
  assert.throws(() => checkSession(undefined, director, directorId), errors.configuration);
  const links = makeLinks();
  for (const key of ['projectId', 'directors', 'workers']) {
    assert.throws(() => checkSession({ ...links, [key]: undefined }, director, directorId),
      errors.configuration);
  }
  delete links.directors[director];
  assert.throws(() => checkSession(links, director, directorId), errors.configuration);
});

test('empty Director or Worker mapping values are rejected', () => {
  const links = makeLinks();
  const withoutDirectorId = { ...links, directors: { ...links.directors, [director]: '' } };
  const withoutWorkerId = { ...links, workers: { [worker]: '   ' } };

  assert.throws(() => checkSession(withoutDirectorId, director, directorId), errors.links);
  assert.throws(() => checkSession(withoutWorkerId, director, directorId), errors.links);
});

test('duplicate identifiers are rejected within Directors and across roles', () => {
  const links = makeLinks();
  const duplicateDirectors = {
    ...links,
    directors: { ...links.directors, [previousDirector]: directorId },
  };
  const duplicateRoles = { ...links, workers: { [worker]: directorId } };

  assert.throws(() => checkSession(duplicateDirectors, director, directorId), errors.links);
  assert.throws(() => checkSession(duplicateRoles, director, directorId), errors.links);
});

test('an inherited Director mapping is rejected even when the identifier matches', () => {
  const links = makeLinks();
  const inheritedDirectors = Object.create(links.directors);

  assert.throws(() => checkSession({ ...links, directors: inheritedDirectors }, director, directorId),
    errors.configuration);
});

test('Worker bindings are specific to one assignment and do not store session identifiers', () => {
  const task = { id: 'Example', worker, version: 1 };
  const assigned = bindWorker(task, makeLinks());
  const another = bindWorker(task, makeLinks());
  assert.notDeepEqual(assigned.workerBinding, another.workerBinding);
  assert.ok(!JSON.stringify(assigned).includes(workerId));
  assert.doesNotThrow(() => checkWorker(assigned, workerId));
  for (const change of [{ id: 'Other' }, { version: 2 }, { worker: 'B' }, { workerBinding: null }]) {
    assert.throws(() => checkWorker({ ...assigned, ...change }, workerId), /Worker.*session/);
  }
  for (const caller of [directorId, previousId, ' ', undefined]) {
    assert.throws(() => checkWorker(assigned, caller), /Worker.*session/);
  }
  assert.throws(() => bindWorker({ ...task, worker: 'toString' }, makeLinks()), /Worker link/);
});
