'use strict';

/** Words for the keys in the admin answers. The welcome questions are in app/(dashboard)/onboarding/steps.ts. */
const { labelOf } = require('../../config/trafficChannels');
const { featureOf } = require('../../config/featureCatalog');

const DEVICES = { d: 'desktop', m: 'phone', t: 'tablet' };

const PLANS = { free: 'Free', standard: 'Standard', professional: 'Pro', agency: 'Agency' };

const BUSINESS = {
  local_business: 'Local Business', ecommerce: 'E-commerce', professional_services: 'Professional Services',
  marketing_agency: 'Marketing / SEO Agency', freelancer: 'Freelancer', affiliate_marketer: 'Affiliate Marketer', blogger: 'Blogger',
  tech_company: 'Tech Company', other: 'Other',
};
const TEAM = { solo: 'Just me', '2_5': '2-5', '6_10': '6-10', '11_20': '11-20', '20_plus': '20+' };
const ROLE = {
  seo_manager: 'SEO Manager', owner_ceo: 'Owner/CEO/GM', content_manager: 'Content Manager',
  marketing_manager: 'Marketing Manager / Head of Marketing', seo_specialist: 'SEO Specialist', content_writer: 'Content Writer', other: 'Other',
};
const REFERRAL = {
  youtube: 'Youtube', content_masterclass: 'Content Optimization Masterclass', external_advisors: 'External Advisors',
  software_reviews: 'Software Reviews', google_search: 'Google Search', linkedin: 'LinkedIn', events: 'Events',
  word_of_mouth: 'Word of Mouth and Peers', facebook: 'Facebook', chatgpt_ai: 'ChatGPT or Other AI', other: 'Other',
};

/** 'schema-markup-generator/article' to 'Schema markup generator: article'. */
function toolLabel(key) {
  const text = key.replace(/\//g, ': ').replace(/-/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const from = (list) => (key) => (Object.hasOwn(list, key) ? list[key] : key); // a key can be any word, also "constructor"
const LABELS = {
  channel: (key) => labelOf(key) || key,
  landing: (key) => key,
  device: (key) => ({ desktop: 'Desktop', phone: 'Phone', tablet: 'Tablet' })[key] || key,
  tool: toolLabel,
  feature: (key) => featureOf(key)?.name || key,
  plan: from(PLANS),
  businessType: from(BUSINESS),
  teamSize: from(TEAM),
  role: from(ROLE),
  referral: from(REFERRAL),
  campaign: (key) => key,
  referrer: (key) => key,
};

module.exports = { DEVICES, PLANS, LABELS };
