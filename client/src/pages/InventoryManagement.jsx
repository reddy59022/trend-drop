import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { FaBox, FaWarehouse, FaSync, FaExclamationTriangle, FaRedo, FaBarcode } from 'react-icons/fa';
import { toast } from 'react-toastify';
import api from '../services/api';
import { listFrom } from '../utils/payload';

const InventoryManagement = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [inventory, setInventory] = useState([]);
  const [showSync, setShowSync] = useState(false);
  // A failed load rendered an empty inventory table ("Total Items: 0"), which
  // is indistinguishable from a seller whose stock really is zero.
  const [error, setError] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [reorderingId, setReorderingId] = useState(null);

  useEffect(() => {
    if (!user) {
      navigate('/login');
      return;
    }
    fetchData();
  }, [user, navigate]);

  const fetchData = async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await api.get('/inventory');
      setInventory(listFrom(res.data, ['items', 'inventory']));
    } catch (error) {
      console.error('Error fetching inventory:', error);
      toast.error('Could not load inventory');
      setError(true);
    } finally {
      setLoading(false);
    }
  };

  const handleSync = async () => {
    // Syncing rewrites warehouse stock; a double click used to POST twice.
    if (syncing) return;
    setSyncing(true);
    try {
      let items = inventory.map(item => ({
        listingId: item.listing?._id,
        quantity: item.quantity,
        location: 'A-1-1'
      })).filter((item) => item.listingId);

      // A seller with no inventory rows yet still needs a way to start
      // managing stock. Seed the warehouse from their real listings instead
      // of POSTing an empty items array, which the server rejects.
      if (items.length === 0) {
        const listingsRes = await api.get('/users/me/listings');
        const listings = Array.isArray(listingsRes.data)
          ? listingsRes.data
          : (listingsRes.data?.listings || []);
        items = listings.map(listing => ({
          listingId: listing._id,
          quantity: Number.isFinite(Number(listing.quantity)) ? Number(listing.quantity) : 0,
          location: 'A-1-1'
        }));
      }

      if (items.length === 0) {
        toast.info('Create a listing before syncing inventory');
        return;
      }

      await api.post('/inventory/sync', {
        warehouse: 'WH-001',
        items,
      });
      toast.success('Inventory synced');
      setShowSync(false);
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to sync inventory');
    } finally {
      setSyncing(false);
    }
  };

  const handleAutoReorder = async (itemId) => {
    if (reorderingId) return;
    setReorderingId(itemId);
    try {
      await api.put(`/inventory/${itemId}/auto-reorder`, {
        enabled: true,
        quantity: 10,
        supplier: 'Main Supplier'
      });
      fetchData();
    } catch (error) {
      console.error('Error setting auto reorder:', error);
      toast.error('Could not update auto-reorder');
    } finally {
      setReorderingId(null);
    }
  };

  if (loading) {
    return (
      <div className="page-container" style={{ maxWidth: 1200, margin: '0 auto' }}>
        <div className="skeleton" style={{ height: 60, borderRadius: 'var(--td-radius-lg)', marginBottom: 20 }} />
        <div className="skeleton" style={{ height: 200, borderRadius: 'var(--td-radius-lg)', marginBottom: 16 }} />
        <div className="skeleton" style={{ height: 400, borderRadius: 'var(--td-radius-lg)' }} />
      </div>
    );
  }

  return (
    <div className="page-container" style={{ maxWidth: 1200, margin: '0 auto' }}>
      <h1 style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 24 }}>
        <FaWarehouse /> Advanced Inventory Management
      </h1>

      {error && (
        <div className="empty-state" role="alert" style={{ marginBottom: 24 }}>
          <h2>Could not load inventory</h2>
          <p>Your stock levels are unchanged. Check your connection and try again.</p>
          <button type="button" className="btn btn-primary" onClick={() => fetchData()}>Try again</button>
        </div>
      )}

      <div style={{ display: error ? 'none' : 'flex', justifyContent: 'space-between', marginBottom: 24, flexWrap: 'wrap', gap: 16 }}>
        <div style={{ flex: 1, minWidth: 200 }}>
          <h3><FaBox /> Inventory Summary</h3>
          <p>Total Items: {inventory.length}</p>
          <p>Low Stock: {inventory.filter(i => i.quantity <= i.lowStockThreshold).length}</p>
          <p>Auto Reorder Enabled: {inventory.filter(i => i.autoReorder?.enabled).length}</p>
        </div>
        
        <button onClick={() => setShowSync(true)} className="btn btn-primary">
          <FaSync /> Sync Inventory
        </button>
      </div>

      {showSync && (
        <div className="glass-card" style={{ padding: 20, marginBottom: 24 }}>
          <h3>Sync Inventory</h3>
          <p>Sync all inventory items with warehouse system.</p>
          <div style={{ display: 'flex', gap: 12 }}>
            <button onClick={handleSync} className="btn btn-primary" disabled={syncing}>
              {syncing ? 'Syncing…' : 'Start Sync'}
            </button>
            <button onClick={() => setShowSync(false)} className="btn btn-outline">
              Cancel
            </button>
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 16 }}>
        {inventory.map(item => (
          <div key={item._id} className="glass-card" style={{ padding: 20 }}>
            <h4 style={{ margin: '0 0 8px 0' }}>{item.listing?.title}</h4>
            <div style={{ marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <FaBarcode /> SKU: {item.sku || 'N/A'}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <FaBox /> Quantity: {item.quantity}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <FaWarehouse /> Location: {item.location || 'N/A'}
              </div>
            </div>
            
            {item.quantity <= item.lowStockThreshold && (
              <div style={{ 
                padding: 8, 
                background: 'var(--td-warning)', 
                borderRadius: 'var(--td-radius-lg)',
                color: 'white',
                marginBottom: 12,
                display: 'flex',
                alignItems: 'center',
                gap: 8
              }}>
                <FaExclamationTriangle /> Low Stock Alert!
              </div>
            )}

            <button
              onClick={() => handleAutoReorder(item._id)}
              className="btn btn-outline"
              disabled={reorderingId === item._id}
              style={{ width: '100%' }}
            >
              <FaRedo /> Enable Auto Reorder
            </button>
          </div>
        ))}

        {inventory.length === 0 && (
          <div className="glass-card" style={{ padding: 40, gridColumn: '1/-1', textAlign: 'center' }}>
            <FaBox size={64} style={{ opacity: 0.3, marginBottom: 16 }} />
            <h3>No inventory items</h3>
            <p>Sync your listings to start managing inventory across warehouses.</p>
          </div>
        )}
      </div>
    </div>
  );
};

export default InventoryManagement;