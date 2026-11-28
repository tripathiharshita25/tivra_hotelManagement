'use strict';
const { get } = require('./db');
const { HttpError } = require('./http');

const getProperty = (propertyId) => get('SELECT * FROM property WHERE id = ?', propertyId);
const mustFind = (row) => { if (!row) throw new HttpError(404, 'not_found'); return row; }; // doosre tenant ka data bhi "not_found" dikhta hai

// Reservation sirf usi tenant+property ki milegi (tenant isolation)
const getReservation = (ctx, id) => mustFind(get('SELECT * FROM reservation WHERE id = ? AND tenant_id = ? AND property_id = ?', id, ctx.tenantId, ctx.propertyId));
const getRoom = (ctx, id) => mustFind(get('SELECT * FROM room WHERE id = ? AND tenant_id = ? AND property_id = ?', id, ctx.tenantId, ctx.propertyId));
module.exports = { getProperty, mustFind, getReservation, getRoom };
