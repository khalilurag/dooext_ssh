'use strict';

/**
 * Odoo refuses to create a database without a country, and its selector form
 * only accepts the ISO 3166-1 alpha-2 code. This is a practical subset with the
 * ones most likely to be picked first.
 */
const COUNTRIES = [
  ['US', 'United States'],
  ['GB', 'United Kingdom'],
  ['IN', 'India'],
  ['SA', 'Saudi Arabia'],
  ['AE', 'United Arab Emirates'],
  ['QA', 'Qatar'],
  ['KW', 'Kuwait'],
  ['BH', 'Bahrain'],
  ['OM', 'Oman'],
  ['JO', 'Jordan'],
  ['EG', 'Egypt'],
  ['TR', 'Turkey'],
  ['PK', 'Pakistan'],
  ['BD', 'Bangladesh'],
  ['LK', 'Sri Lanka'],
  ['NP', 'Nepal'],
  ['MY', 'Malaysia'],
  ['SG', 'Singapore'],
  ['ID', 'Indonesia'],
  ['PH', 'Philippines'],
  ['TH', 'Thailand'],
  ['VN', 'Viet Nam'],
  ['CN', 'China'],
  ['JP', 'Japan'],
  ['KR', 'South Korea'],
  ['AU', 'Australia'],
  ['NZ', 'New Zealand'],
  ['CA', 'Canada'],
  ['MX', 'Mexico'],
  ['BR', 'Brazil'],
  ['AR', 'Argentina'],
  ['CL', 'Chile'],
  ['CO', 'Colombia'],
  ['ZA', 'South Africa'],
  ['NG', 'Nigeria'],
  ['KE', 'Kenya'],
  ['GH', 'Ghana'],
  ['MA', 'Morocco'],
  ['TN', 'Tunisia'],
  ['DE', 'Germany'],
  ['FR', 'France'],
  ['ES', 'Spain'],
  ['PT', 'Portugal'],
  ['IT', 'Italy'],
  ['NL', 'Netherlands'],
  ['BE', 'Belgium'],
  ['CH', 'Switzerland'],
  ['AT', 'Austria'],
  ['SE', 'Sweden'],
  ['NO', 'Norway'],
  ['DK', 'Denmark'],
  ['FI', 'Finland'],
  ['PL', 'Poland'],
  ['CZ', 'Czechia'],
  ['RO', 'Romania'],
  ['GR', 'Greece'],
  ['IE', 'Ireland'],
  ['RU', 'Russian Federation'],
  ['UA', 'Ukraine'],
  ['IL', 'Israel'],
].map(([code, label]) => ({ code, label }));

function has(code) {
  return COUNTRIES.some((c) => c.code === String(code || '').toUpperCase());
}

module.exports = { COUNTRIES, has };
