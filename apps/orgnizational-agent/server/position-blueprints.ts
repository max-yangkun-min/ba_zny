import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface PositionMemberTag {
  memberId: string;
  tags: string[];
}

export interface PositionBlueprint {
  id: string;
  name: string;
  department: string;
  description: string;
  responsibilities: string[];
  tags: string[];
  memberTags: PositionMemberTag[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  name: string;
  department: string;
  description: string;
  responsibilities: string;
  tags: string;
  member_tags: string;
  version: number;
  created_at: string;
  updated_at: string;
}

const SEED = [
  ['华东销售', '销售部', '负责华东区域客户开发、商机推进与回款。'],
  ['华南销售', '销售部', '负责华南区域客户开发、商机推进与回款。'],
  ['客服一线', '客户成功部', '处理客户咨询、投诉与一线工单。'],
  ['售后工程师', '客户成功部', '处理售后问题、现场支持与故障闭环。'],
  ['采购', '供应链', '负责供应商、采购订单与到货跟进。'],
  ['生产计划', '生产部', '负责生产计划、排产与交付节奏。'],
  ['仓储物流', '供应链', '负责仓库、出入库与物流协调。'],
  ['质量检验', '质量部', '负责来料、过程与成品质量检验。'],
  ['财务对账', '财务部', '负责银行流水、应收应付和差异核对。'],
  ['应收管理', '财务部', '负责应收账款、账龄与催收。'],
  ['法务合同', '法务部', '负责合同审核、条款风险与用印。'],
  ['招聘专员', '人力资源部', '负责招聘需求、候选人跟进与入职。'],
  ['HRBP', '人力资源部', '负责业务组织、人才与员工关系。'],
  ['研发经理', '研发部', '负责研发计划、技术方案与交付质量。'],
  ['测试工程师', '研发部', '负责测试计划、用例与质量验收。'],
  ['产品经理', '产品部', '负责需求、产品方案与跨团队推进。'],
  ['市场活动', '市场部', '负责市场活动策划、执行与复盘。'],
  ['品牌内容', '市场部', '负责品牌内容、渠道与传播素材。'],
  ['行政', '行政部', '负责办公、资产与日常行政支持。'],
  ['IT 服务台', '信息技术部', '负责内部 IT 支持、账号与设备问题。'],
] as const;

export class PositionBlueprintRepo {
  constructor(private readonly db: DatabaseSync, private readonly organizationId = 'default', private readonly organizationName = '领铄智能') {}

  init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS position_blueprints(
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        department TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        responsibilities TEXT NOT NULL DEFAULT '[]',
        tags TEXT NOT NULL DEFAULT '[]',
        member_tags TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1,
        org_id TEXT NOT NULL DEFAULT 'default',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const columns = this.db.prepare('PRAGMA table_info(position_blueprints)').all() as unknown as { name: string }[];
    if (!columns.some(column => column.name === 'org_id')) this.db.exec("ALTER TABLE position_blueprints ADD COLUMN org_id TEXT NOT NULL DEFAULT 'default'");
    const count = this.db.prepare('SELECT count(*) AS n FROM position_blueprints WHERE org_id=?').get(this.organizationId) as { n: number };
    if (count.n === 0) {
      const now = new Date().toISOString();
      const insert = this.db.prepare(`INSERT INTO position_blueprints(id,name,department,description,responsibilities,tags,member_tags,version,org_id,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
      for (const [name, department, description] of SEED) {
        insert.run(`pos-${randomUUID()}`, name, department, description, '[]', '[]', '[]', 1, this.organizationId, now, now);
      }
    }
  }

  list(): PositionBlueprint[] {
    return this.db.prepare('SELECT * FROM position_blueprints WHERE org_id=? ORDER BY updated_at DESC').all(this.organizationId).map(row => this.view(row as unknown as Row));
  }

  get(id: string): PositionBlueprint | null {
    const row = this.db.prepare('SELECT * FROM position_blueprints WHERE id=? AND org_id=?').get(id, this.organizationId) as unknown as Row | undefined;
    return row ? this.view(row) : null;
  }

  create(input: Omit<PositionBlueprint, 'id' | 'version' | 'createdAt' | 'updatedAt'>): PositionBlueprint {
    const id = `pos-${randomUUID()}`;
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO position_blueprints(id,name,department,description,responsibilities,tags,member_tags,version,org_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, input.name, input.department, input.description, JSON.stringify(input.responsibilities), JSON.stringify(input.tags), JSON.stringify(input.memberTags), 1, this.organizationId, now, now,
    );
    return this.get(id)!;
  }

  update(id: string, input: Omit<PositionBlueprint, 'id' | 'version' | 'createdAt' | 'updatedAt'>): PositionBlueprint {
    const current = this.get(id);
    if (!current) throw new Error('岗位蓝图不存在');
    const now = new Date().toISOString();
    this.db.prepare(`UPDATE position_blueprints SET name=?, department=?, description=?, responsibilities=?, tags=?, member_tags=?, version=?, updated_at=? WHERE id=? AND org_id=?`)
      .run(input.name, input.department, input.description, JSON.stringify(input.responsibilities), JSON.stringify(input.tags), JSON.stringify(input.memberTags), current.version + 1, now, id, this.organizationId);
    return this.get(id)!;
  }

  remove(id: string): boolean {
    return this.db.prepare('DELETE FROM position_blueprints WHERE id=? AND org_id=?').run(id, this.organizationId).changes > 0;
  }

  organization() {
    return { id: this.organizationId, name: this.organizationName };
  }

  private view(row: Row): PositionBlueprint {
    return {
      id: row.id,
      name: row.name,
      department: row.department,
      description: row.description,
      responsibilities: JSON.parse(row.responsibilities) as string[],
      tags: JSON.parse(row.tags) as string[],
      memberTags: JSON.parse(row.member_tags) as PositionMemberTag[],
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
