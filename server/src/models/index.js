import { DataTypes } from 'sequelize'
import { sequelize } from '../db.js'

// Physical ranges for readings and coordinates (invariant I5). Exported so request validation
// in later versions uses the same numbers.
export const RANGES = {
  temperatureC: [-60, 60],
  humidityPct: [0, 100],
  windSpeedMs: [0, Infinity],
  precipitationMm: [0, Infinity],
  latitude: [-90, 90],
  longitude: [-180, 180],
}

// Romania's 8 development regions.
export const REGION_NAMES = ['Nord-Est', 'Sud-Est', 'Sud-Muntenia', 'Sud-Vest Oltenia', 'Vest', 'Nord-Vest', 'Centru', 'București-Ilfov']

export const ROLES = ['analyst', 'admin']
export const DATASET_STATUSES = ['draft', 'validating', 'published', 'archived']

// Sequelize has no CHECK constraint support, but passes a string column type verbatim into
// CREATE TABLE. Each column gets both a DB-level CHECK (the guarantee) and a model validator
// (a readable error before the query is sent). Note: SQLite CHECK failures surface as
// SequelizeUniqueConstraintError, so error mapping must inspect the message.
function rangeColumn(name, { allowNull = false } = {}) {
  const [min, max] = RANGES[name]
  const conditions = [`\`${name}\` >= ${min}`]
  if (max !== Infinity) conditions.push(`\`${name}\` <= ${max}`)
  return {
    type: `REAL CHECK (${conditions.join(' AND ')})`,
    allowNull,
    validate: max === Infinity ? { min } : { min, max },
  }
}

function enumColumn(name, values, defaultValue) {
  const list = values.map((v) => `'${v}'`).join(', ')
  return {
    type: `TEXT CHECK (\`${name}\` IN (${list}))`,
    allowNull: false,
    defaultValue,
    validate: { isIn: [values] },
  }
}

export const User = sequelize.define('User', {
  username: { type: DataTypes.STRING, allowNull: false, unique: true, validate: { len: [3, 32] } },
  passwordHash: { type: DataTypes.STRING, allowNull: false },
  role: enumColumn('role', ROLES, 'analyst'),
})

export const Station = sequelize.define('Station', {
  code: { type: DataTypes.STRING, allowNull: false, unique: true },
  name: { type: DataTypes.STRING, allowNull: false },
  region: { type: DataTypes.STRING, allowNull: false },
  latitude: rangeColumn('latitude'),
  longitude: rangeColumn('longitude'),
  elevationM: { type: DataTypes.REAL },
})

export const Dataset = sequelize.define('Dataset', {
  name: { type: DataTypes.STRING, allowNull: false, unique: true, validate: { len: [1, 100] } },
  description: { type: DataTypes.TEXT },
  status: enumColumn('status', DATASET_STATUSES, 'draft'),
  validationError: { type: DataTypes.TEXT },
  publishedAt: { type: DataTypes.DATE },
})

// I4 in the database: readings can be added or changed only while their dataset is a draft. A
// trigger rather than a check in the service, because it runs inside the INSERT or UPDATE statement
// itself, so it also holds when an upload races with a submit. (A missing dataset makes the subquery
// NULL, so the trigger stays quiet and the foreign key reports it.)
const DRAFT_ONLY_TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS readings_draft_only_insert BEFORE INSERT ON Readings
   WHEN (SELECT status FROM Datasets WHERE id = NEW.datasetId) <> 'draft'
   BEGIN SELECT RAISE(ABORT, 'DATASET_NOT_DRAFT'); END`,
  `CREATE TRIGGER IF NOT EXISTS readings_draft_only_update BEFORE UPDATE ON Readings
   WHEN (SELECT status FROM Datasets WHERE id = OLD.datasetId) <> 'draft'
     OR (SELECT status FROM Datasets WHERE id = NEW.datasetId) <> 'draft'
   BEGIN SELECT RAISE(ABORT, 'DATASET_NOT_DRAFT'); END`,
]

// DBP (docs/adr/0001-dbp-indexes.md): one index per sortable field, so every readings page is an
// index range scan in the requested order instead of a full scan plus a sort of the whole dataset.
// `id` is not listed: id is the INTEGER PRIMARY KEY, i.e. SQLite's rowid, which every index entry
// already ends with, so (datasetId, field) is ordered by (field, id) exactly as keyset paging needs.
export const SORT_FIELDS = ['recordedAt', 'temperatureC', 'humidityPct', 'windSpeedMs', 'precipitationMm']
export const SORT_INDEXES = SORT_FIELDS.map((field) => ({
  name: `readings_dataset_${field}`,
  fields: ['datasetId', field],
}))

// DBP (docs/adr/0002-dbp-aggregation-index.md): a covering index for GROUP BY. It holds every
// column an aggregate reads, so SQLite reads only this dataset's index entries, sequentially, and
// never the table. Ordered by station first, so grouping by station needs no sort at all.
export const AGGREGATE_INDEX = {
  name: 'readings_dataset_aggregate',
  fields: ['datasetId', 'stationId', 'recordedAt', 'temperatureC', 'humidityPct', 'windSpeedMs', 'precipitationMm'],
}

export const Reading = sequelize.define(
  'Reading',
  {
    recordedAt: { type: DataTypes.DATE, allowNull: false },
    temperatureC: rangeColumn('temperatureC'),
    humidityPct: rangeColumn('humidityPct'),
    windSpeedMs: rangeColumn('windSpeedMs'),
    precipitationMm: rangeColumn('precipitationMm'),
  },
  {
    // 100k+ rows that never change after publishing: createdAt/updatedAt would only cost space.
    timestamps: false,
    indexes: [{ unique: true, fields: ['datasetId', 'stationId', 'recordedAt'] }, ...SORT_INDEXES, AGGREGATE_INDEX],
  },
)

Reading.addHook('afterSync', async () => {
  for (const sql of DRAFT_ONLY_TRIGGERS) await sequelize.query(sql)
})

export const SavedAnalysis = sequelize.define(
  'SavedAnalysis',
  {
    name: { type: DataTypes.STRING, allowNull: false, validate: { len: [1, 100] } },
    definition: { type: DataTypes.JSON, allowNull: false },
  },
  { indexes: [{ unique: true, fields: ['ownerId', 'name'] }] },
)

// A login session. tokenHash is the SHA-256 of the cookie token; the token itself is never stored.
export const Session = sequelize.define(
  'Session',
  {
    tokenHash: { type: DataTypes.STRING(64), primaryKey: true },
    expiresAt: { type: DataTypes.DATE, allowNull: false },
  },
  { updatedAt: false },
)

const required = (name) => ({ foreignKey: { name, allowNull: false } })

User.hasMany(Session, { ...required('userId'), onDelete: 'CASCADE' })
Session.belongsTo(User, required('userId'))

User.hasMany(Dataset, { ...required('createdById'), onDelete: 'RESTRICT' })
Dataset.belongsTo(User, { ...required('createdById'), as: 'createdBy' })

Dataset.hasMany(Reading, { ...required('datasetId'), onDelete: 'CASCADE' })
Reading.belongsTo(Dataset, required('datasetId'))

Station.hasMany(Reading, { ...required('stationId'), onDelete: 'RESTRICT' })
Reading.belongsTo(Station, required('stationId'))

User.hasMany(SavedAnalysis, { ...required('ownerId'), onDelete: 'CASCADE' })
SavedAnalysis.belongsTo(User, { ...required('ownerId'), as: 'owner' })

Dataset.hasMany(SavedAnalysis, { ...required('datasetId'), onDelete: 'RESTRICT' })
SavedAnalysis.belongsTo(Dataset, required('datasetId'))

export { sequelize }
