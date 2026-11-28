import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import { toast } from 'react-toastify';
import { FaRulerHorizontal } from 'react-icons/fa';

const SizeRecommendation = () => {
  const { user } = useAuth();
  const [measurements, setMeasurements] = useState({
    bust: '',
    waist: '',
    hip: '',
    inseam: '',
  });
  const [savedMeasurements, setSavedMeasurements] = useState(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    fetchMeasurements();
  }, []);

  const fetchMeasurements = async () => {
    try {
      const res = await api.get('/size-guides/recommendations');
      setSavedMeasurements(res.data);
    } catch (error) {
      // No saved measurements yet
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      const res = await api.post('/size-guides/recommendations', measurements);
      setSavedMeasurements(res.data);
      toast.success('Measurements saved!');
    } catch (error) {
      toast.error('Failed to save measurements');
    }
    setLoading(false);
  };

  if (!user) {
    return (
      <div className="page-container">
        <div className="empty-state">
          <div className="empty-state-icon"><FaRulerHorizontal aria-hidden="true" /></div>
          <h2>Size Recommendations</h2>
          <p>Please login to save your measurements and get personalized recommendations.</p>
          <Link to="/login" className="btn btn-primary">Login</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="page-container">
      <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <FaRulerHorizontal /> Size Recommendations
      </h1>

      <div className="glass-card" style={{ padding: 'var(--td-space-lg)' }}>
        <h3 style={{ marginBottom: 'var(--td-space-md)' }}>Your Measurements</h3>
        <form onSubmit={handleSave}>
          <div className="form-grid">
            <div className="form-group">
              <label htmlFor="size-recommendation-bust" className="form-label">Bust (in)</label>
              <input id="size-recommendation-bust"
                type="number"
                className="form-input"
                value={measurements.bust}
                onChange={e => setMeasurements({...measurements, bust: e.target.value})}
                placeholder="34"
                step="0.5"
              />
            </div>
            <div className="form-group">
              <label htmlFor="size-recommendation-waist" className="form-label">Waist (in)</label>
              <input id="size-recommendation-waist"
                type="number"
                className="form-input"
                value={measurements.waist}
                onChange={e => setMeasurements({...measurements, waist: e.target.value})}
                placeholder="26"
                step="0.5"
              />
            </div>
            <div className="form-group">
              <label htmlFor="size-recommendation-hip" className="form-label">Hip (in)</label>
              <input id="size-recommendation-hip"
                type="number"
                className="form-input"
                value={measurements.hip}
                onChange={e => setMeasurements({...measurements, hip: e.target.value})}
                placeholder="36"
                step="0.5"
              />
            </div>
            <div className="form-group">
              <label htmlFor="size-recommendation-inseam" className="form-label">Inseam (in)</label>
              <input id="size-recommendation-inseam"
                type="number"
                className="form-input"
                value={measurements.inseam}
                onChange={e => setMeasurements({...measurements, inseam: e.target.value})}
                placeholder="32"
                step="0.5"
              />
            </div>
          </div>
          <button type="submit" className="btn btn-primary" disabled={loading}>
            {loading ? 'Saving...' : 'Save Measurements'}
          </button>
        </form>
      </div>

      {/* Only render with a genuine recommendation: an empty/partial GET
          record (no size, 0% confidence) used to paint a blank gradient
          badge and a "Size  recommended" title. */}
      {savedMeasurements && savedMeasurements.recommendedSize && (
        <div className="glass-card" style={{ marginTop: 'var(--td-space-lg)', padding: 'var(--td-space-lg)' }}>
          <h3 style={{ marginBottom: 'var(--td-space-md)' }}>Your Recommended Size</h3>
          <div className="size-result">
            <div className="size-result-badge" aria-hidden="true">{savedMeasurements.recommendedSize}</div>
            <div className="size-result-info">
              <div className="size-result-title">Size {savedMeasurements.recommendedSize} recommended</div>
              <div className="size-result-confidence">Confidence: {savedMeasurements.confidenceScore}%</div>
              <div className="size-result-meter" role="img" aria-label={`Confidence ${savedMeasurements.confidenceScore}%`}
                ><span className="size-result-meter-fill" style={{ width: `${Math.max(0, Math.min(100, savedMeasurements.confidenceScore || 0))}%` }} /></div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default SizeRecommendation;