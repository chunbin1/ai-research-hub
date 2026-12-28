import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import {
  initEvalTables, createRun, setQuestionCount, insertResult, finishRun,
  getLatestRunByDoc, getResults, hasRunningRun, aggregateStats, markStaleRunsFailed,
  deleteEvalByDoc,
} from './evalStore.ts'

test('run 生命周期 + 最新 run + 聚合', () => {
  const db = new Database(':memory:')
  initEvalTables(db)

  const runId = createRun('docA')
  assert.equal(hasRunningRun('docA'), true)
  setQuestionCount(runId, 2)
  insertResult(runId, { question: 'q1', expected: 'e1', retrieved_sections: '["§1"]', answer: 'a1', recall: 1, precision: 0.5, faithfulness: 1, relevancy: 1, reasoning: '{}' })
  insertResult(runId, { question: 'q2', expected: 'e2', retrieved_sections: '[]', answer: 'a2', recall: 0, precision: 0, faithfulness: 0.5, relevancy: 0.5, reasoning: '{}' })
  finishRun(runId, { recall: 0.5, precision: 0.25, faithfulness: 0.75, relevancy: 0.75 })

  assert.equal(hasRunningRun('docA'), false)
  const latest = getLatestRunByDoc('docA')!
  assert.equal(latest.status, 'done')
  assert.equal(latest.question_count, 2)
  assert.equal(latest.avg_recall, 0.5)
  assert.equal(getResults(runId).length, 2)

  const stats = aggregateStats()
  assert.equal(stats.docsEvaluated, 1)
  assert.equal(stats.avgRecall, 0.5)
})

test('markStaleRunsFailed 把 running 翻 failed', () => {
  const db = new Database(':memory:')
  initEvalTables(db)
  createRun('docB')
  markStaleRunsFailed()
  assert.equal(hasRunningRun('docB'), false)
  assert.equal(getLatestRunByDoc('docB')!.status, 'failed')
})

test('deleteEvalByDoc 级联删除指定文档的 eval_results 与 eval_runs', () => {
  const db = new Database(':memory:')
  initEvalTables(db)
  const r1 = createRun('doc1')
  insertResult(r1, { question: 'q1', expected: 'e1', retrieved_sections: '[]', answer: 'a1', recall: 1, precision: 1, faithfulness: 1, relevancy: 1, reasoning: '{}' })
  finishRun(r1, { recall: 1, precision: 1, faithfulness: 1, relevancy: 1 })
  const r2 = createRun('doc2')
  insertResult(r2, { question: 'q2', expected: 'e2', retrieved_sections: '[]', answer: 'a2', recall: 0.5, precision: 0.5, faithfulness: 0.5, relevancy: 0.5, reasoning: '{}' })
  finishRun(r2, { recall: 0.5, precision: 0.5, faithfulness: 0.5, relevancy: 0.5 })

  deleteEvalByDoc('doc1')
  assert.equal(getLatestRunByDoc('doc1'), null)
  assert.equal(getResults(r1).length, 0)
  assert.equal(getLatestRunByDoc('doc2')!.status, 'done')
  assert.equal(getResults(r2).length, 1)
  assert.equal(aggregateStats().docsEvaluated, 1)
  assert.equal(aggregateStats().avgRecall, 0.5)
})

test('存在 documents 表时，aggregateStats 自动忽略已删文档的残留评测', () => {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE documents (id TEXT PRIMARY KEY)')
  db.prepare('INSERT INTO documents (id) VALUES (?)').run('alive')
  initEvalTables(db)

  const rAlive = createRun('alive')
  finishRun(rAlive, { recall: 0.8, precision: 0.8, faithfulness: 0.8, relevancy: 0.8 })
  const rDeleted = createRun('deleted_doc')
  finishRun(rDeleted, { recall: 0.1, precision: 0.1, faithfulness: 0.1, relevancy: 0.1 })

  const stats = aggregateStats()
  assert.equal(stats.docsEvaluated, 1)
  assert.equal(stats.avgRecall, 0.8)
})
