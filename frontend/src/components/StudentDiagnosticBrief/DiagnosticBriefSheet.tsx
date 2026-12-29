import React from 'react';
import type { DiagnosticBriefModel } from './briefModel';
import './diagnosticBrief.css';

interface DiagnosticBriefSheetProps {
  model: DiagnosticBriefModel;
  testId?: string;
}

/**
 * 纯语义 HTML/CSS 学情诊断简报正文：屏幕预览与 A4 打印/PDF 共用同一组件。
 */
const DiagnosticBriefSheet: React.FC<DiagnosticBriefSheetProps> = ({ model, testId }) => {
  const { overview, distribution, sliceStatus } = model;
  const statsError = sliceStatus.quizStats === 'error' || overview.allTimeAttempts == null;
  const feedbackError = sliceStatus.feedback === 'error' || !distribution;
  const wrongsError = sliceStatus.wrongs === 'error' || overview.pendingWrongsCount == null;
  const artifactsError = sliceStatus.artifacts === 'error';
  const pendingCount = overview.allTimePending ?? 0;

  return (
    <article
      className="diag-brief-sheet"
      data-testid={testId || 'diagnostic-brief-sheet'}
      data-scenario={model.scenario}
      data-subject-id={model.subjectId}
    >
      <header className="diag-brief-header">
        <div>
          <div className="diag-brief-eyebrow">知学 AI 教育平台 · 个人学情诊断简报</div>
          <h1 className="diag-brief-title">{model.subjectName} — 学情诊断简报</h1>
          <div className="diag-brief-meta">
            <span><strong>学生：</strong>{model.studentName}</span>
            {model.courseTitle && model.courseTitle !== model.subjectName && (
              <span><strong>所属课程：</strong>{model.courseTitle}</span>
            )}
            <span><strong>数据范围：</strong>{model.scopeSummary}</span>
            <span><strong>生成时间：</strong>{model.generatedAt}</span>
          </div>
        </div>
        <span className={`diag-brief-badge is-${model.scenario}`} data-testid="diagnostic-brief-scenario">
          {model.scenarioLabel}
        </span>
      </header>

      <p className="diag-brief-headline">{model.headline}</p>

      {model.limitations.length > 0 && (
        <div className="diag-brief-callout" data-testid="diagnostic-brief-limitations">
          <div className="diag-brief-callout-title">样本与统计口径说明</div>
          <ul>
            {model.limitations.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
        </div>
      )}

      {/* 一、学情总览与掌握分布 */}
      <section className="diag-brief-section">
        <h2 className="diag-brief-section-title">一、学情总览与掌握分布</h2>
        <div className="diag-brief-kpi-grid">
          <div className="diag-brief-kpi-card">
            <div className="diag-brief-kpi-label">累计正确率（全历史）</div>
            <div className="diag-brief-kpi-value" data-testid="brief-kpi-accuracy">
              {statsError
                ? '数据不可用'
                : overview.allTimeAccuracyPct != null
                  ? `${overview.allTimeAccuracyPct}%`
                  : pendingCount > 0
                    ? '待判分'
                    : '—'}
            </div>
            <div className="diag-brief-kpi-sub">
              {statsError
                ? '作答统计接口加载失败（暂未纳入统计）'
                : (
                  <>
                    累计 {overview.allTimeAttempts} 次（对 {overview.allTimeCorrect ?? 0} / 错 {overview.allTimeWrong ?? 0}
                    {pendingCount > 0 ? ` / 待判 ${pendingCount}` : ''}）
                  </>
                )}
            </div>
          </div>

          <div className="diag-brief-kpi-card">
            <div className="diag-brief-kpi-label">近 {model.days} 天动态</div>
            <div className="diag-brief-kpi-value" data-testid="brief-kpi-window">
              {feedbackError
                ? '数据不可用'
                : overview.windowAccuracyPct != null
                  ? `${overview.windowAccuracyPct}%`
                  : '—'}
            </div>
            <div className="diag-brief-kpi-sub">
              {feedbackError
                ? '学情反馈接口加载失败'
                : (
                  <>
                    窗口内 {overview.windowAttempts ?? 0} 次作答
                    {overview.recent7dDeltaPct != null
                      ? ` · 近7天 ${overview.recent7dDeltaPct >= 0 ? '+' : ''}${overview.recent7dDeltaPct}%`
                      : ''}
                  </>
                )}
            </div>
          </div>

          <div className="diag-brief-kpi-card">
            <div className="diag-brief-kpi-label">已评估知识点</div>
            <div className="diag-brief-kpi-value" data-testid="brief-kpi-evaluated">
              {feedbackError ? '数据不可用' : `${distribution.evaluatedPoints} / ${distribution.totalPoints}`}
            </div>
            <div className="diag-brief-kpi-sub">
              {feedbackError
                ? '知识点掌握分布加载失败'
                : `独立有效证据 ${overview.independentEvidenceTotal ?? 0} 条 · 复测转对 ${overview.recoveredQuestions ?? 0} 题`}
            </div>
          </div>

          <div className="diag-brief-kpi-card">
            <div className="diag-brief-kpi-label">当前待清错题</div>
            <div className="diag-brief-kpi-value" data-testid="brief-kpi-wrongs">
              {wrongsError ? '数据不可用' : `${overview.pendingWrongsCount} 道`}
            </div>
            <div className="diag-brief-kpi-sub">
              {wrongsError
                ? '错题列表接口加载失败（暂未纳入统计）'
                : (overview.excludedTotal ?? 0) > 0
                  ? `另含 ${overview.excludedTotal} 次看答案后/排除记录`
                  : '按最近一次独立/复测结果统计'}
            </div>
          </div>
        </div>

        {feedbackError ? (
          <div className="diag-brief-muted" data-testid="brief-state-distribution" style={{ marginTop: 6 }}>
            知识点掌握分布：数据不可用（学情反馈接口加载失败）。
          </div>
        ) : (
          <div className="diag-brief-dist-row" data-testid="brief-state-distribution">
            <span className="diag-brief-dist-pill is-mastered">已巩固：{distribution.mastered}</span>
            <span className="diag-brief-dist-pill is-developing">巩固中：{distribution.developing}</span>
            <span className="diag-brief-dist-pill is-forgetting">待复习：{distribution.forgetting}</span>
            <span className="diag-brief-dist-pill is-weak">优先巩固：{distribution.weak}</span>
            <span className="diag-brief-dist-pill is-unassessed">未评估：{distribution.unassessed}</span>
          </div>
        )}
        <div className="diag-brief-muted" style={{ marginTop: 6 }}>{model.scopeNote}</div>
      </section>

      {/* 二、关键学习证据 */}
      <section className="diag-brief-section">
        <h2 className="diag-brief-section-title">二、关键学习证据</h2>
        {feedbackError ? (
          <div className="diag-brief-muted">关键学习证据：数据不可用（学情反馈接口加载失败，请重试后查看）。</div>
        ) : model.recentEvidence.length === 0 ? (
          <div className="diag-brief-muted">当前暂无已记录的近期作答证据。</div>
        ) : (
          <ul className="diag-brief-list" data-testid="brief-evidence-list">
            {model.recentEvidence.map((ev) => (
              <li key={ev.id} className="diag-brief-item">
                <div className="diag-brief-item-head">
                  <span className={`diag-brief-tag is-${ev.verdict}`}>{ev.verdictLabel}</span>
                  <span className="diag-brief-tag is-blue">{ev.knowledgePoint}</span>
                  {ev.errorLabel && <span className="diag-brief-tag is-warn">错因：{ev.errorLabel}</span>}
                  {ev.teacherRegraded && <span className="diag-brief-tag is-blue">含教师改判</span>}
                  {ev.createdAt && <span className="diag-brief-muted">{ev.createdAt}</span>}
                </div>
                <div>{ev.stem}</div>
                <div className="diag-brief-muted">我的作答：{ev.userAnswerText}</div>
              </li>
            ))}
          </ul>
        )}

        {model.teacherFeedback.length > 0 && (
          <>
            <h3 className="diag-brief-subsection-title">教师正式批改反馈</h3>
            <ul className="diag-brief-list">
              {model.teacherFeedback.map((tf) => (
                <li key={tf.id} className="diag-brief-item">
                  <div className="diag-brief-item-head">
                    <span className="diag-brief-tag is-blue">{tf.verdictLabel}</span>
                    {tf.knowledgePoint && <span className="diag-brief-tag">{tf.knowledgePoint}</span>}
                    {tf.gradedAt && <span className="diag-brief-muted">{tf.gradedAt}</span>}
                  </div>
                  <div>{tf.stem}</div>
                  {tf.reason && <div className="diag-brief-muted">教师评语：{tf.reason}</div>}
                </li>
              ))}
            </ul>
          </>
        )}

        {model.pretestObservations.length > 0 && (
          <>
            <h3 className="diag-brief-subsection-title">课堂补测观察建议（练习记录 · 不计入正式成绩）</h3>
            <ul className="diag-brief-list">
              {model.pretestObservations.map((po) => (
                <li key={po.id} className="diag-brief-item">
                  <div className="diag-brief-item-head">
                    <span className="diag-brief-tag is-warn">{po.judgeLabel}</span>
                    {po.knowledgePoint && <span className="diag-brief-tag">{po.knowledgePoint}</span>}
                    <span className="diag-brief-tag">不计入正式成绩</span>
                    {po.createdAt && <span className="diag-brief-muted">{po.createdAt}</span>}
                  </div>
                  <div>{po.note}</div>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {/* 三、薄弱点、前置溯因与错因画像 */}
      <section className="diag-brief-section">
        <h2 className="diag-brief-section-title">三、薄弱知识点与错因画像</h2>
        {feedbackError ? (
          <div className="diag-brief-muted">薄弱知识点与错因画像：数据不可用（学情反馈接口加载失败）。</div>
        ) : model.weakPoints.length === 0 ? (
          <div className="diag-brief-muted">
            {model.unassessedPointNames.length > 0
              ? `当前所有知识点尚未评估（包括：${model.unassessedPointNames.slice(0, 6).join('、')}${model.unassessedPointNames.length > 6 ? ' 等' : ''}），暂不判定为薄弱。`
              : '当前学科暂无已评估知识点明细。'}
          </div>
        ) : (
          <table className="diag-brief-table" data-testid="brief-weak-points-table">
            <thead>
              <tr>
                <th style={{ width: '24%' }}>知识点</th>
                <th style={{ width: '13%' }}>状态</th>
                <th style={{ width: '12%' }}>掌握估计</th>
                <th style={{ width: '19%' }}>作答证据</th>
                <th>诊断说明 / 复测状态</th>
              </tr>
            </thead>
            <tbody>
              {model.weakPoints.map((wp) => (
                <tr key={wp.id}>
                  <td><strong>{wp.name}</strong></td>
                  <td>{wp.statusLabel}</td>
                  <td>{wp.masteryPct != null ? `${wp.masteryPct}%` : '未评估'}</td>
                  <td>
                    独立对 {wp.correctCount} / 错 {wp.wrongCount}
                    {wp.reviewCount > 0 ? ` · 复测 ${wp.reviewCount}` : ''}
                    {wp.excludedCount > 0 ? ` · 排除 ${wp.excludedCount}` : ''}
                  </td>
                  <td>
                    {wp.reason || '按当前独立证据统计'}
                    {wp.dueDate ? `（建议复测日：${wp.dueDate}）` : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {model.rootCauses.length > 0 && (
          <>
            <h3 className="diag-brief-subsection-title">图谱前置薄弱溯因</h3>
            <ul className="diag-brief-list">
              {model.rootCauses.map((rc, idx) => (
                <li key={idx} className="diag-brief-item">
                  <strong>{rc.knowledgePoint}</strong>：{rc.summary}
                  {rc.weakPrerequisites.length > 0 && (
                    <span className="diag-brief-muted">（薄弱前置：{rc.weakPrerequisites.join('、')}）</span>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}

        {model.errorCauses.length > 0 && (
          <>
            <h3 className="diag-brief-subsection-title">近 {model.days} 天错因诊所画像</h3>
            <table className="diag-brief-table">
              <thead>
                <tr>
                  <th style={{ width: '20%' }}>错因类别</th>
                  <th style={{ width: '16%' }}>次数与占比</th>
                  <th>确定性改进策略</th>
                </tr>
              </thead>
              <tbody>
                {model.errorCauses.map((ec) => (
                  <tr key={ec.code}>
                    <td><strong>{ec.label}</strong></td>
                    <td>{ec.count} 次（{Math.round(ec.ratio * 100)}%）</td>
                    <td>{ec.advice || '做题前先重点自检此类失误。'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}

        {wrongsError ? (
          <>
            <h3 className="diag-brief-subsection-title">待清错题摘要（不含标准答案与解析）</h3>
            <div className="diag-brief-muted" data-testid="brief-wrongs-unavailable">
              待清错题列表：数据不可用（错题列表接口加载失败，暂未纳入统计）。
            </div>
          </>
        ) : model.pendingWrongs.length > 0 && (
          <>
            <h3 className="diag-brief-subsection-title">待清错题摘要（不含标准答案与解析）</h3>
            <ul className="diag-brief-list" data-testid="brief-wrongs-list">
              {model.pendingWrongs.map((w) => (
                <li key={w.questionId} className="diag-brief-item">
                  <div className="diag-brief-item-head">
                    <span className="diag-brief-tag is-warn">{w.knowledgePoint}</span>
                    <span className="diag-brief-tag">{w.sourceChannelLabel}</span>
                    {w.errorLabel && <span className="diag-brief-tag is-warn">错因：{w.errorLabel}</span>}
                    <span className="diag-brief-muted">累计作答 {w.attemptCount} 次</span>
                  </div>
                  <div>{w.stem}</div>
                  <div className="diag-brief-muted">
                    我的上次作答：{w.userAnswerText}
                    {w.teacherReason ? ` · 教师评语：${w.teacherReason}` : ''}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {/* 四、可执行复习与巩固建议 */}
      <section className="diag-brief-section">
        <h2 className="diag-brief-section-title">四、可执行复习建议</h2>
        {model.nextAction && (
          <div className="diag-brief-item" style={{ marginBottom: 8, borderColor: '#c7d2fe', background: '#eef2ff' }}>
            <div>
              <strong>优先行动：{model.nextAction.label}「{model.nextAction.concept}」</strong>
            </div>
            <div className="diag-brief-muted" style={{ color: '#3730a3' }}>{model.nextAction.reason}</div>
          </div>
        )}

        {model.learningChain.length > 0 && (
          <>
            <h3 className="diag-brief-subsection-title">推荐巩固顺序</h3>
            <ul className="diag-brief-list" style={{ marginBottom: 8 }}>
              {model.learningChain.map((step) => (
                <li key={step.step_no} className="diag-brief-item">
                  <span className="diag-brief-tag is-blue">第 {step.step_no} 步 · {step.phase_label}</span>{' '}
                  <strong>{step.concept}</strong>（{step.action_label}）— {step.reason}
                </li>
              ))}
            </ul>
          </>
        )}

        {model.forgettingAlerts.length > 0 && (
          <>
            <h3 className="diag-brief-subsection-title">遗忘曲线复测提醒</h3>
            <ul className="diag-brief-list" style={{ marginBottom: 8 }}>
              {model.forgettingAlerts.map((al, idx) => (
                <li key={idx} className="diag-brief-item">
                  <span className={`diag-brief-tag ${al.overdue ? 'is-wrong' : 'is-warn'}`}>
                    {al.overdue ? '已逾期复测' : '临近复测'}
                  </span>{' '}
                  <strong>{al.knowledge_point}</strong>
                  {al.due_date && <span className="diag-brief-muted"> · 复测日 {String(al.due_date).slice(0, 10)}</span>}
                  {al.retrievability != null && (
                    <span className="diag-brief-muted"> · 记忆留存估计 {Math.round(al.retrievability * 100)}%</span>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}

        <ul className="diag-brief-list" data-testid="brief-action-tips">
          {model.actionTips.map((tip, idx) => (
            <li key={idx} className="diag-brief-item">{idx + 1}. {tip}</li>
          ))}
        </ul>

        {artifactsError ? (
          <>
            <h3 className="diag-brief-subsection-title">近期已保存学习成果</h3>
            <div className="diag-brief-muted">学习成果列表：数据不可用（接口加载失败）。</div>
          </>
        ) : model.artifacts.length > 0 && (
          <>
            <h3 className="diag-brief-subsection-title">近期已保存学习成果</h3>
            <ul className="diag-brief-list">
              {model.artifacts.map((a) => (
                <li key={a.id} className="diag-brief-item">
                  <span className="diag-brief-tag">{a.kindLabel}</span>{' '}
                  <strong>{a.title}</strong>
                  {a.updatedAt && <span className="diag-brief-muted"> · 更新于 {a.updatedAt}</span>}
                  {a.stale && <span className="diag-brief-tag is-warn" style={{ marginLeft: 6 }}>关联资料已更新</span>}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <footer className="diag-brief-footer">
        声明：本简报由前端基于当前登录学生本人已授权可见的真实学情记录实时生成，未调用大模型；
        课堂补测观察与看答案后重做均不计入正式作业成绩或独立掌握证据；简报不含他人数据、标准答案及教师私有资料。
      </footer>
    </article>
  );
};

export default DiagnosticBriefSheet;
