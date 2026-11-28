'use strict';
const { run } = require('./db');
const { uuid, nowISO } = require('./util');

// Critical badlaav ka record: kisne (actor), kab, kya (before/after)
function audit(ctx, action, entity, entityId, before, after) {
  run('INSERT INTO audit_event (id, tenant_id, property_id, actor_user_id, action, entity, entity_id, before_json, after_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    uuid(), ctx.tenantId, ctx.propertyId || null, ctx.user ? ctx.user.id : null, action, entity, entityId,
    before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after), nowISO());
}
module.exports = { audit };
