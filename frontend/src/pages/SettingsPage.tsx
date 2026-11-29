import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, Card, Col, Input, Row, Segmented, Space, Tabs, Tag, Typography, message } from 'antd';
import {
  AudioOutlined, BarChartOutlined, DatabaseOutlined, EditOutlined, InfoCircleOutlined,
  RobotOutlined, SafetyCertificateOutlined, SettingOutlined, SlidersOutlined,
  SolutionOutlined, UserOutlined,
} from '@ant-design/icons';
import PersonalizationSettings from '../components/PersonalizationSettings';
import SpeechSettings from '../components/SpeechSettings';
import TeacherActivation from '../components/TeacherActivation';
import SubjectSelector from '../components/SubjectSelector';
import SystemStatusPanel from '../components/SystemStatusPanel';
import UserAvatar from '../components/UserAvatar';
import { updateProfile, uploadAvatar } from '../api/auth';
import { getHealth } from '../api/health';
import { useAuth } from '../context/AuthContext';
import { useCourse } from '../context/CourseContext';
import { useIsNarrow } from '../hooks/useIsNarrow';
import { readNavMode, writeNavMode, type NavMode } from '../components/AppChrome/navMode';

const { Title, Text, Paragraph } = Typography;

type SettingsTabKey = 'appearance' | 'study' | 'account' | 'system';

const TAB_ALIASES: Record<string, SettingsTabKey> = {
  preference: 'appearance',
  appearance: 'appearance',
  study: 'study',
  speech: 'study',
  account: 'account',
  teacher: 'account',
  system: 'system',
  status: 'system',
};

const SettingsPage: React.FC = () => {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const isNarrow = useIsNarrow('(max-width: 960px)');
  const { user, refreshUser } = useAuth();
  const { currentSubjectId } = useCourse();
  const isTeacher = user?.role === 'teacher' || user?.role === 'admin';

  const avatarInputRef = useRef<HTMLInputElement>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);

  const [selectedSubject, setSelectedSubject] = useState<string>(currentSubjectId || '');
  const [version, setVersion] = useState<string>('');
  const [navMode, setNavMode] = useState<NavMode>(readNavMode);
  const defaultTab: SettingsTabKey = isTeacher ? 'account' : 'appearance';
  const initialTab = TAB_ALIASES[params.get('tab') || ''] || defaultTab;
  const [activeTab, setActiveTab] = useState<SettingsTabKey>(initialTab);

  useEffect(() => {
    if (currentSubjectId && !selectedSubject) setSelectedSubject(currentSubjectId);
  }, [currentSubjectId, selectedSubject]);

  useEffect(() => {
    const mapped = TAB_ALIASES[params.get('tab') || ''];
    if (mapped) setActiveTab(mapped);
  }, [params]);

  useEffect(() => {
    let alive = true;
    getHealth()
      .then((info) => { if (alive) setVersion(info?.version || ''); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const handleTabChange = (key: string) => {
    const next = (TAB_ALIASES[key] || defaultTab) as SettingsTabKey;
    setActiveTab(next);
    setParams((prev) => {
      const updated = new URLSearchParams(prev);
      updated.set('tab', next);
      return updated;
    }, { replace: true });
  };

  const displayName = user?.display_name || user?.username || '—';

  const saveName = async () => {
    const name = nameDraft.trim();
    if (!name) {
      message.warning('姓名不能为空');
      return;
    }
    setSavingProfile(true);
    try {
      await updateProfile(name);
      await refreshUser();
      setEditingName(false);
      message.success('姓名已更新');
    } catch (e: any) {
      message.error(e?.response?.data?.message || e?.message || '姓名更新失败');
    } finally {
      setSavingProfile(false);
    }
  };

  const changeAvatar = async (file: File) => {
    setSavingProfile(true);
    try {
      await uploadAvatar(file);
      await refreshUser();
      message.success('头像已更新');
    } catch (e: any) {
      message.error(e?.message || '头像上传失败');
    } finally {
      setSavingProfile(false);
    }
  };

  const renderProfileEditorCard = () => (
    <Card size="small" type="inner" title={isTeacher ? '教师个人资料' : '学生个人资料'}>
      <input
        ref={avatarInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/gif"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void changeAvatar(file);
        }}
      />
      <Space align="center" size={16} wrap>
        <UserAvatar user={user} size={56} onClick={() => avatarInputRef.current?.click()} />
        <Space direction="vertical" size={4}>
          <Space size={8} wrap>
            {editingName ? (
              <>
                <Input
                  size="small"
                  value={nameDraft}
                  maxLength={40}
                  autoFocus
                  style={{ width: 180 }}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onPressEnter={() => void saveName()}
                />
                <Button size="small" type="primary" loading={savingProfile} onClick={() => void saveName()}>保存</Button>
                <Button size="small" disabled={savingProfile} onClick={() => setEditingName(false)}>取消</Button>
              </>
            ) : (
              <>
                <Text strong style={{ fontSize: 16 }}>{displayName}</Text>
                <Tag color={user?.role === 'admin' ? 'gold' : isTeacher ? 'blue' : 'green'}>
                  {user?.role === 'admin' ? '管理员' : isTeacher ? '教师' : '学生'}
                </Tag>
                <Button
                  type="link"
                  size="small"
                  icon={<EditOutlined />}
                  style={{ padding: 0 }}
                  onClick={() => { setNameDraft(displayName); setEditingName(true); }}
                >
                  修改姓名
                </Button>
              </>
            )}
          </Space>
          <Text type="secondary" style={{ fontSize: 12 }}>
            登录账号：{user?.username || '—'}
          </Text>
          <Button size="small" disabled={savingProfile} onClick={() => avatarInputRef.current?.click()}>
            更换头像
          </Button>
        </Space>
      </Space>
    </Card>
  );

  const navModeCard = (
    <Card size="small" type="inner" title="全局导航方式">
      <Space direction="vertical" size={10} style={{ width: '100%' }}>
        <Text type="secondary" style={{ fontSize: 13 }}>
          顶栏平时收成顶部拉条，展开即可切页；左轮不留导航条，在空白处右键（或长按）打开并用滚轮换页。
        </Text>
        <Segmented
          value={navMode}
          onChange={(value) => {
            const next: NavMode = value === 'cylinder' ? 'cylinder' : 'top';
            setNavMode(next);
            writeNavMode(next);
          }}
          options={[
            { label: '顶栏模式（默认）', value: 'top' },
            { label: '左轮模式', value: 'cylinder' },
          ]}
        />
      </Space>
    </Card>
  );

  const systemInfoTab = {
    key: 'system',
    label: (
      <Space size={6}>
        <InfoCircleOutlined />
        <span>运行状态与关于</span>
      </Space>
    ),
    children: (
      <Row gutter={[16, 16]}>
        <Col xs={24} lg={13}>
          <SystemStatusPanel />
        </Col>
        <Col xs={24} lg={11}>
          <Space direction="vertical" size={14} style={{ width: '100%' }}>
            <Card size="small" type="inner" title="系统信息">
              <Space direction="vertical" size={8} style={{ width: '100%', fontSize: 13 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <Text type="secondary">系统名称</Text>
                  <Text>知学 · RAG 智慧教育系统</Text>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <Text type="secondary">当前端</Text>
                  <Text>{isTeacher ? '教师教学端' : '学生学习端'}</Text>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <Text type="secondary">当前版本</Text>
                  <Text>{version || '—'}</Text>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <Text type="secondary">开发接口</Text>
                  <Space size={12}>
                    <a href="/docs" target="_blank" rel="noopener noreferrer">API 文档</a>
                    <a href="/health" target="_blank" rel="noopener noreferrer">健康检查</a>
                  </Space>
                </div>
              </Space>
            </Card>

            <Card size="small" type="inner" title="架构说明（RAG 与自适应闭环）">
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <Paragraph style={{ marginBottom: 4, fontSize: 12 }}>
                  <strong>检索层：</strong>FAISS 向量 + 稀疏倒排 BM25 + 知识图谱概念扩展 + 多信号融合精排。
                </Paragraph>
                <Paragraph style={{ marginBottom: 4, fontSize: 12 }}>
                  <strong>教学闭环：</strong>知识图谱前置溯因、BKT + FSRS 掌握度与遗忘追踪、靶向出题与师生权限严格隔离。
                </Paragraph>
              </Space>
            </Card>
          </Space>
        </Col>
      </Row>
    ),
  };

  // 师生完全分离的设置选项卡：学生不出现任何教师认证/成为教师项；教师不出现任何学生学习偏好项
  const tabItems = isTeacher
    ? [
        {
          key: 'account',
          label: (
            <Space size={6}>
              <SafetyCertificateOutlined />
              <span>教师资料与邀请码</span>
            </Space>
          ),
          children: (
            <Row gutter={[16, 16]}>
              <Col xs={24} lg={10}>
                {renderProfileEditorCard()}
              </Col>
              <Col xs={24} lg={14}>
                <TeacherActivation />
              </Col>
            </Row>
          ),
        },
        {
          key: 'appearance',
          label: (
            <Space size={6}>
              <SlidersOutlined />
              <span>界面与语音</span>
            </Space>
          ),
          children: (
            <Row gutter={[16, 16]}>
              <Col xs={24} lg={11}>
                {navModeCard}
              </Col>
              <Col xs={24} lg={13}>
                <SpeechSettings />
              </Col>
            </Row>
          ),
        },
        systemInfoTab,
      ]
    : [
        {
          key: 'appearance',
          label: (
            <Space size={6}>
              <SlidersOutlined />
              <span>界面与讲解偏好</span>
            </Space>
          ),
          children: (
            <Row gutter={[16, 16]}>
              <Col xs={24} lg={10}>
                <Space direction="vertical" size={14} style={{ width: '100%' }}>
                  {navModeCard}
                  <Card size="small" type="inner" title="个人学情首页">
                    <Space direction="vertical" size={10} style={{ width: '100%' }}>
                      <Text type="secondary" style={{ fontSize: 13 }}>
                        登录后默认进入「个人学情」首页，集中展示掌握诊断、知识图谱攻克链、遗忘预警、错因画像与教师批改评语。
                      </Text>
                      <Button type="primary" ghost size="small" icon={<BarChartOutlined />} onClick={() => navigate('/me')}>
                        前往个人学情
                      </Button>
                    </Space>
                  </Card>
                </Space>
              </Col>

              <Col xs={24} lg={14}>
                <div id="preference">
                  <PersonalizationSettings userId={user?.id} subjectId={selectedSubject || currentSubjectId || ''} />
                </div>
              </Col>
            </Row>
          ),
        },
        {
          key: 'study',
          label: (
            <Space size={6}>
              <AudioOutlined />
              <span>学科与语音</span>
            </Space>
          ),
          children: (
            <Row gutter={[16, 16]}>
              <Col xs={24} lg={12}>
                <SpeechSettings />
              </Col>
              <Col xs={24} lg={12}>
                <Space direction="vertical" size={14} style={{ width: '100%' }}>
                  <Card size="small" type="inner" title={<Space><UserOutlined />当前默认学习学科</Space>}>
                    <SubjectSelector value={selectedSubject} onChange={setSelectedSubject} />
                  </Card>

                  <Card size="small" type="inner" title={<Space><DatabaseOutlined />资料库（班级资料 / 个人资料）</Space>}>
                    <Space direction="vertical" size={8} style={{ width: '100%' }}>
                      <Text type="secondary" style={{ fontSize: 13 }}>
                        班级课程资料由授课老师同步下发（只读学习）；个人自建资料由你独立上传维护（仅自己可见）。
                      </Text>
                      <Link to="/student/materials">
                        <Button size="small">管理我的资料库</Button>
                      </Link>
                    </Space>
                  </Card>
                </Space>
              </Col>
            </Row>
          ),
        },
        {
          key: 'account',
          label: (
            <Space size={6}>
              <UserOutlined />
              <span>个人账号资料</span>
            </Space>
          ),
          children: (
            <Row gutter={[16, 16]}>
              <Col xs={24} lg={12}>
                {renderProfileEditorCard()}
              </Col>
              <Col xs={24} lg={12}>
                <Card size="small" type="inner" title="数据与隐私说明">
                  <Space direction="vertical" size={8} style={{ width: '100%' }}>
                    <Text type="secondary" style={{ fontSize: 13 }}>
                      你的个人自建学科、笔记本成果与 AI 对话记录仅归属于当前学生账号；已加入班级的作业作答情况仅本班任课教师可见。
                    </Text>
                  </Space>
                </Card>
              </Col>
            </Row>
          ),
        },
        systemInfoTab,
      ];

  return (
    <div className="app-page app-page-wide">
      <Card size="small" styles={{ body: { padding: '12px 18px' } }} style={{ marginBottom: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
          <Space size={10} align="center">
            <SettingOutlined style={{ fontSize: 20, color: 'var(--color-primary)' }} />
            <div>
              <Title level={4} style={{ margin: 0, fontSize: 17 }}>
                {isTeacher ? '教师端系统设置' : '学生端设置'}
              </Title>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {isTeacher
                  ? '管理教师个人资料、同事注册认证码、界面导航与系统运行状态'
                  : '管理界面导航、AI 讲解风格、语音输入、个人资料与运行状态'}
              </Text>
            </div>
          </Space>
          <Space size={8} wrap>
            {isTeacher ? (
              <Button type="primary" icon={<SolutionOutlined />} onClick={() => navigate('/teacher')}>
                返回教师工作台
              </Button>
            ) : (
              <>
                <Button icon={<BarChartOutlined />} onClick={() => navigate('/me')}>返回个人学情</Button>
                <Button type="primary" icon={<RobotOutlined />} onClick={() => navigate('/student')}>进入 AI 伴学</Button>
              </>
            )}
          </Space>
        </div>
      </Card>

      <Card size="small" styles={{ body: { padding: isNarrow ? '10px 14px 16px' : '16px 20px' } }}>
        <Tabs
          tabPosition={isNarrow ? 'top' : 'left'}
          activeKey={tabItems.some((t) => t.key === activeTab) ? activeTab : tabItems[0].key}
          onChange={handleTabChange}
          items={tabItems}
        />
      </Card>
    </div>
  );
};

export default SettingsPage;
