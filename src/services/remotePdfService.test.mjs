import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { buildDocumentPayload } = require('./remotePdfService.js');

describe('quotation capacity payload', () => {
  it('uses the saved approved capacity and the high-capacity template', () => {
    const payload = buildDocumentPayload('quotation', {
      id: 1257,
      name: 'Sumitra Devi',
      approved_capacity: 3,
      applied_capacity: 9,
      project_cost: 200000,
    });

    expect(payload.document_name).toBe('quotation_high_dynamic.docx');
    expect(payload.approved_capacity).toBe('3');
    expect(payload.capacity).toBe('3');
    expect(payload.pv_quantity).toBe(6);
  });

  it('preserves decimal approved capacities', () => {
    const payload = buildDocumentPayload('quotation', {
      id: 1,
      name: 'Test Client',
      approved_capacity: 1.125,
      project_cost: 100000,
    });

    expect(payload.document_name).toBe('quotation_dynamic.docx');
    expect(payload.approved_capacity).toBe('1.125');
    expect(payload.pv_quantity).toBe(4);
  });

  it('does not fall back to applied capacity when approved capacity is missing', () => {
    expect(() => buildDocumentPayload('quotation', {
      id: 1,
      name: 'Test Client',
      applied_capacity: 3,
      project_cost: 100000,
    })).toThrow('Approved Capacity');
  });
});

describe('quotation solar PV module quantity slabs', () => {
  const cases = [
    [1, 2],
    [1.1, 2],
    [2, 4],
    [3, 6],
    [4, 8],
    [5, 10],
  ];

  it.each(cases)('maps %s kW approved capacity to %s panels', (capacity, quantity) => {
    const payload = buildDocumentPayload('quotation', {
      id: 1,
      name: 'Test Client',
      approved_capacity: capacity,
      project_cost: 100000,
    });

    expect(payload.pv_quantity).toBe(quantity);
  });
});

describe('project commissioning certificate payload', () => {
  it('uses the work completion template and installation data', () => {
    const payload = buildDocumentPayload('project_commissioning_certificate', {
      id: 22,
      name: 'Test Consumer',
      phone: '9876543210',
      consumer_no: 'K-100',
      application_number: 'APP-100',
      installation_date: '2026-08-20',
      discom_name: 'Test DISCOM',
      discom_user_id: 'DISCOM-22',
      sub_division: 'AEN Test',
      state_name: 'Rajasthan',
      district_name: 'Jaipur',
      pv_manufacturer: 'PV Brand',
      pv_capacity: 550,
      pv_quantity: 6,
      pv_total_capacity: 3.3,
      inverter_manufacturer: 'Inverter Brand',
      inverter_capacity: 3,
      inverter_serial_no: 'INV-001, INV-002',
    });

    expect(payload.document_name).toBe('work_completion_report.docx');
    expect(payload.application_no).toBe('APP-100');
    expect(payload.pv_capacity).toBe('550.00');
    expect(payload.in_capacity).toBe('3.00');
    expect(payload.inverter_serial_no).toBe('INV-001, INV-002');
    expect(payload.discom_id).toBe('DISCOM-22');
  });
});

describe('meter testing report payloads', () => {
  const consumer = {
    name: 'Test Consumer',
    phone: '9876543210',
    consumer_no: 'K-100',
    sub_division: 'AEN Test',
    district_name: 'Jaipur',
    net_meter_no: 'NET-100',
    net_phase: '3 Phase',
    net_make_of: 'Secure',
    solar_meter_no: 'SOLAR-100',
    solar_phase: '3 Phase',
    solar_make_of: 'Genus',
  };

  it('maps net meter details to the net meter template', () => {
    const payload = buildDocumentPayload('testing_of_net_meter', consumer);
    expect(payload.document_name).toBe('testing_of_net_meter.docx');
    expect(payload.net_meter_no).toBe('NET-100');
    expect(payload.net_phase).toBe('3 Phase');
    expect(payload.net_make_of).toBe('Secure');
  });

  it('maps solar meter details to the solar meter template', () => {
    const payload = buildDocumentPayload('testing_of_solar_meter', consumer);
    expect(payload.document_name).toBe('testing_of_solar_meter.docx');
    expect(payload.solar_meter_no).toBe('SOLAR-100');
    expect(payload.solar_phase).toBe('3 Phase');
    expect(payload.solar_make_of).toBe('Genus');
  });
});
