import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
const require = createRequire(import.meta.url)
const { ROLES, PERMISSIONS } = require('../src/constants')

describe('role hierarchy', () => {
  it('keeps distribution and field roles in the expected order', () => {
    expect(ROLES.ADMIN.rank).toBeLessThan(ROLES.STATE_DISTRIBUTOR.rank)
    expect(ROLES.STATE_DISTRIBUTOR.rank).toBeLessThan(ROLES.DISTRICT_DISTRIBUTOR.rank)
    expect(ROLES.DISTRICT_DISTRIBUTOR.rank).toBeLessThan(ROLES.DEALER.rank)
    expect(ROLES.DEALER.rank).toBeLessThan(ROLES.RM.rank)
    expect(ROLES.RM.rank).toBeLessThan(ROLES.INSTALLER.rank)
    expect(ROLES.BANKER.rank).toBe(ROLES.INSTALLER.rank)
  })
  it('has unique permission keys', () => {
    const keys = PERMISSIONS.map(([key]) => key)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

