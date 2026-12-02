import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getLegalDocuments } from '../services/api';
import { useTheme } from '../context/ThemeContext';
import { CONTACT_EMAIL, contactMailto } from '../utils/contact';

// Reviewed baseline list: keeps the page usable if the documents request
// fails, and is replaced by the server's registry whenever it answers.
const FALLBACK_DOCUMENTS = [
  { type: 'terms', title: 'Terms of Service' },
  { type: 'privacy', title: 'Privacy Notice' },
  { type: 'cookies', title: 'Cookie and Tracking Notice' },
  { type: 'buyer', title: 'Buyer Rules and Returns' },
  { type: 'seller', title: 'Seller Rules and Payouts' },
  { type: 'prohibited', title: 'Prohibited Items and Conduct' },
];

export default function LegalCenter() {
  const { country } = useTheme();
  const [documents, setDocuments] = useState(FALLBACK_DOCUMENTS);

  useEffect(() => {
    let active = true;
    // The country selects a published policy pack, so a reader in Germany sees
    // the counsel-approved German titles instead of the platform baseline.
    Promise.resolve(getLegalDocuments(country || undefined))
      .then((res) => {
        const list = res?.data?.documents;
        if (active && Array.isArray(list) && list.length > 0) setDocuments(list);
      })
      .catch(() => { /* the baseline list above stays usable */ });
    return () => { active = false; };
  }, [country]);

  return (
    <div className="page-container" style={{ maxWidth: 900, margin: '0 auto' }}>
      <h1 className="page-title">Legal center</h1>
      <p>Review the rules and notices that apply to your use of TrendDrop. Country-specific mandatory rights always prevail where required by law.</p>
      <div className="glass-card" style={{ padding: 24, display: 'grid', gap: 12 }}>
        {documents.map((document) => (
          <Link key={document.type} to={`/legal/${document.type}`} className="btn btn-outline">
            {document.title}
            {document.version && (
              <span style={{ fontSize: 11, color: 'var(--td-text-tertiary)' }}>{document.version}</span>
            )}
          </Link>
        ))}
      </div>
      <p style={{ marginTop: 24, fontSize: 13, color: 'var(--td-text-tertiary)' }}>
        Need help or want to exercise a privacy right? Email{' '}
        <a href={contactMailto('TrendDrop legal or privacy request')}>{CONTACT_EMAIL}</a>.
      </p>
    </div>
  );
}
