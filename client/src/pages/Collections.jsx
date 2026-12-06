import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useConfirm } from '../context/ConfirmContext';
import { useNavigate, useParams } from 'react-router-dom';
import {
  getSellerCollections,
  getCollection,
  createCollection,
  updateCollection,
  removeListingFromCollection,
  deleteCollection,
} from '../services/api';
import ListingCard from '../components/ListingCard';
import { FaStore, FaPlus, FaTrash, FaEdit, FaTimes, FaSave, FaImage } from 'react-icons/fa';
import { toast } from 'react-toastify';

const Collections = () => {
  const { user } = useAuth();
  const confirmDialog = useConfirm();
  const navigate = useNavigate();
  const { sellerId } = useParams();
  const isOwner = user?._id === sellerId;

  const [collections, setCollections] = useState([]);
  const [activeCollection, setActiveCollection] = useState(null);
  const [collectionListings, setCollectionListings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState({ name: '', description: '' });
  // Saving used to be fire-and-forget: a double tap created two collections,
  // and a blank name closed over a silent `return` with no explanation.
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState('');

  // Which seller / collection the page is showing right now. Responses for a
  // seller or collection the visitor has already navigated away from are
  // dropped: the page used to keep the previous seller's selected collection
  // (and its items) under the new seller's URL, indefinitely if that seller's
  // collections came back empty.
  const sellerIdRef = useRef(sellerId);
  sellerIdRef.current = sellerId;
  const activeCollectionRef = useRef(activeCollection?._id || null);
  activeCollectionRef.current = activeCollection?._id || null;

  useEffect(() => {
    if (!sellerId) { navigate('/'); return; }
    setCollections([]);
    setActiveCollection(null);
    setCollectionListings([]);
    setLoading(true);
    fetchCollections();
  }, [sellerId]); // eslint-disable-line

  const fetchCollections = async () => {
    const requestedSeller = sellerId;
    try {
      const res = await getSellerCollections(requestedSeller);
      if (sellerIdRef.current !== requestedSeller) return;
      // A malformed body (an object instead of an array) used to reach
      // `collections.map` and blank the whole page.
      const list = Array.isArray(res.data) ? res.data : [];
      setCollections(list);
      // Use the ref, not the closure value: on a seller change this fetch still
      // sees the previous seller's active collection and would skip selecting
      // the new seller's first one, leaving nothing highlighted or loaded.
      if (list.length > 0 && !activeCollectionRef.current) {
        setActiveCollection(list[0]);
      }
    } catch (error) {
      if (sellerIdRef.current !== requestedSeller) return;
      console.error('Error fetching collections:', error);
      toast.error('Could not load collections');
    } finally {
      if (sellerIdRef.current === requestedSeller) setLoading(false);
    }
  };

  useEffect(() => {
    if (activeCollection?._id) {
      fetchCollectionListings(activeCollection._id);
    }
  }, [activeCollection?._id]); // eslint-disable-line

  const fetchCollectionListings = async (id) => {
    try {
      const res = await getCollection(id);
      if (activeCollectionRef.current !== id) return;
      setCollectionListings(res.data.listings || []);
    } catch (error) {
      if (activeCollectionRef.current !== id) return;
      console.error('Error fetching collection listings:', error);
      toast.error('Could not load the items in this collection');
      setCollectionListings([]);
    }
  };

  const handleCreate = async () => {
    if (creating) return;
    if (!form.name.trim()) {
      setFormError('Enter a collection name');
      return;
    }
    setCreating(true);
    setFormError('');
    try {
      await createCollection({ name: form.name, description: form.description });
      setForm({ name: '', description: '' });
      setShowCreateForm(false);
      fetchCollections();
    } catch (error) {
      console.error('Error creating collection:', error);
      toast.error('Could not create the collection');
    } finally {
      setCreating(false);
    }
  };

  const handleUpdate = async (id) => {
    if (!form.name.trim()) {
      setFormError('Enter a collection name');
      return;
    }
    setFormError('');
    try {
      await updateCollection(id, { name: form.name, description: form.description });
      // The open collection kept its old name until it was reselected.
      if (activeCollection?._id === id) {
        setActiveCollection((prev) => (prev ? { ...prev, name: form.name, description: form.description } : prev));
      }
      setEditingId(null);
      setForm({ name: '', description: '' });
      fetchCollections();
    } catch (error) {
      console.error('Error updating collection:', error);
      toast.error('Could not update the collection');
    }
  };

  const handleDelete = async (id) => {
    const ok = await confirmDialog({
      title: 'Delete collection?',
      message: 'Delete this collection?',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteCollection(id);
      if (activeCollection?._id === id) setActiveCollection(null);
      fetchCollections();
    } catch (error) {
      console.error('Error deleting collection:', error);
      toast.error('Could not delete the collection');
    }
  };

  const handleRemoveListing = async (collectionId, listingId) => {
    try {
      await removeListingFromCollection(collectionId, listingId);
      fetchCollectionListings(collectionId);
    } catch (error) {
      console.error('Error removing listing:', error);
      toast.error('Could not remove the listing');
    }
  };

  const startEdit = (col) => {
    setEditingId(col._id);
    setForm({ name: col.name || '', description: col.description || '' });
  };

  if (loading) {
    return (
      <div className="page-container" style={{ maxWidth: 1000, margin: '0 auto' }}>
        <div className="skeleton" style={{ height: 100, borderRadius: 'var(--td-radius-lg)', marginBottom: 16 }} />
        <div className="skeleton" style={{ height: 300, borderRadius: 'var(--td-radius-lg)' }} />
      </div>
    );
  }

  return (
    <div className="page-container" style={{ maxWidth: 1000, margin: '0 auto' }}>
      <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 12, justifyContent: 'space-between' }}>
        <span><FaStore /> Collections</span>
        {isOwner && (
          <button onClick={() => { setShowCreateForm(!showCreateForm); setEditingId(null); setForm({ name: '', description: '' }); }} className="btn btn-primary btn-sm" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <FaPlus /> New Collection
          </button>
        )}
      </h1>

      {/* Create/Edit Form */}
      {showCreateForm && (
        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-lg)', animation: 'fadeInUp 0.2s ease-out' }}>
          <h3 style={{ marginBottom: 12, fontWeight: 600 }}>New Collection</h3>
          {formError && (
            <div role="alert" style={{ fontSize: 13, color: 'var(--td-error)', marginBottom: 8 }}>{formError}</div>
          )}
          <input
            type="text"
            aria-label="Collection name"
            placeholder="Collection name"
            value={form.name}
            onChange={e => { setForm({ ...form, name: e.target.value }); setFormError(''); }}
            className="input"
            style={{ marginBottom: 8 }}
          />
          <textarea
            aria-label="Collection description"
            placeholder="Description (optional)"
            value={form.description}
            onChange={e => setForm({ ...form, description: e.target.value })}
            className="input"
            style={{ marginBottom: 12, minHeight: 60 }}
          />
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={handleCreate} className="btn btn-primary btn-sm" disabled={creating}><FaSave /> Create</button>
            <button onClick={() => setShowCreateForm(false)} className="btn btn-outline btn-sm"><FaTimes /> Cancel</button>
          </div>
        </div>
      )}

      {collections.length === 0 ? (
        <div className="empty-state" style={{ padding: 'var(--td-space-xxl)' }}>
          <div className="empty-state-icon"><FaStore /></div>
          <h3>No collections yet</h3>
          <p>{isOwner ? 'Create your first collection to organize your listings' : 'This seller hasn\'t created any collections yet'}</p>
        </div>
      ) : (
        <div style={{ display: 'flex', gap: 'var(--td-space-lg)' }}>
          {/* Sidebar - Collection List */}
          <div style={{ width: 260, flexShrink: 0 }}>
            <div className="glass-card" style={{ overflow: 'hidden' }}>
              {collections.map(col => (
                <div
                  key={col._id}
                  onClick={() => setActiveCollection(col)}
                  style={{
                    padding: '14px 16px',
                    cursor: 'pointer',
                    borderLeft: activeCollection?._id === col._id ? '3px solid var(--td-primary)' : '3px solid transparent',
                    background: activeCollection?._id === col._id ? 'rgba(108, 92, 231, 0.08)' : 'transparent',
                    transition: 'all 0.2s',
                    borderBottom: '1px solid var(--td-border-light)',
                  }}
                >
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{col.name}</div>
                  <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', marginTop: 2 }}>
                    {col.listingCount || 0} items
                    {col.active === false && <span style={{ color: 'var(--td-warning)', marginLeft: 6 }}>(hidden)</span>}
                  </div>
                  {isOwner && editingId !== col._id && (
                    <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                      <button onClick={e => { e.stopPropagation(); startEdit(col); }} aria-label={`Edit collection ${col.name || ''}`.trim()} className="btn btn-sm" style={{ background: 'rgba(108,92,231,0.1)', color: 'var(--td-primary)', border: 'none', padding: '2px 8px' }}>
                        <FaEdit size={11} />
                      </button>
                      <button onClick={e => { e.stopPropagation(); handleDelete(col._id); }} aria-label={`Delete collection ${col.name || ''}`.trim()} className="btn btn-sm" style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none', padding: '2px 8px' }}>
                        <FaTrash size={11} />
                      </button>
                    </div>
                  )}
                  {isOwner && editingId === col._id && (
                    <div style={{ marginTop: 8 }}>
                      <input
                        type="text"
                        aria-label="Collection name"
                        value={form.name}
                        onChange={e => setForm({ ...form, name: e.target.value })}
                        className="input"
                        style={{ fontSize: 12, padding: '4px 8px', marginBottom: 4 }}
                        onClick={e => e.stopPropagation()}
                      />
                      <textarea
                        aria-label="Collection description"
                        value={form.description}
                        onChange={e => setForm({ ...form, description: e.target.value })}
                        className="input"
                        style={{ fontSize: 12, padding: '4px 8px', marginBottom: 4, minHeight: 40 }}
                        onClick={e => e.stopPropagation()}
                      />
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button onClick={e => { e.stopPropagation(); handleUpdate(col._id); }} aria-label="Save collection" className="btn btn-sm" style={{ background: 'rgba(0,200,83,0.1)', color: 'var(--td-success)', border: 'none', padding: '2px 8px' }}>
                          <FaSave size={11} />
                        </button>
                        <button onClick={e => { e.stopPropagation(); setEditingId(null); setForm({ name: '', description: '' }); }} aria-label="Cancel editing collection" className="btn btn-sm" style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none', padding: '2px 8px' }}>
                          <FaTimes size={11} />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Main - Collection Listings */}
          <div style={{ flex: 1, minWidth: 0 }}>
            {activeCollection ? (
              <div>
                <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-md)' }}>
                  <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>{activeCollection.name}</h2>
                  {activeCollection.description && (
                    <p style={{ color: 'var(--td-text-secondary)', fontSize: 14 }}>{activeCollection.description}</p>
                  )}
                  <div style={{ fontSize: 13, color: 'var(--td-text-tertiary)', marginTop: 8 }}>
                    {collectionListings.length} item{collectionListings.length !== 1 ? 's' : ''}
                  </div>
                </div>

                {collectionListings.length === 0 ? (
                  <div className="empty-state" style={{ padding: 'var(--td-space-xl)' }}>
                    <FaImage size={48} color="var(--td-text-tertiary)" />
                    <h3>Collection is empty</h3>
                    <p>Add listings to this collection to showcase them</p>
                  </div>
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 12 }}>
                    {collectionListings.map(listing => (
                      <div key={listing._id} style={{ position: 'relative' }}>
                        <ListingCard listing={listing} />
                        {isOwner && (
                          <button
                            onClick={() => handleRemoveListing(activeCollection._id, listing._id)}
                            aria-label={`Remove ${listing.title || 'listing'} from collection`}
                            className="btn btn-sm"
                            style={{
                              position: 'absolute', top: 8, right: 8, zIndex: 2,
                              background: 'rgba(255,23,68,0.9)', color: '#fff', border: 'none',
                              borderRadius: '50%', width: 28, height: 28, display: 'flex',
                              alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
                            }}
                          >
                            <FaTimes size={12} />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="glass-card" style={{ padding: 'var(--td-space-xl)', textAlign: 'center' }}>
                <FaStore size={48} color="var(--td-text-tertiary)" />
                <h3 style={{ marginTop: 12 }}>Select a collection</h3>
                <p style={{ color: 'var(--td-text-tertiary)' }}>Choose a collection from the sidebar to view its items</p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default Collections;