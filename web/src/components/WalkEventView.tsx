import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { WalkMapComponent, type WalkMapComponentRef } from './WalkMapComponent';
import { OrganizerPinModal } from './OrganizerPinModal';
import { LocationBroadcaster } from './LocationBroadcaster';
import { PlaceSearchBar } from './PlaceSearchBar';
import { Toast, useToast } from './Toast';
import { useLiveLocation, useGeolocation } from '../hooks';
import { haversineDistance, formatDistance, estimateWalkMinutes } from '../utils/geo';
import { getWalkEvent, updateWalkEventStatus, updateWalkEventRoute, clearOrganizerLocation } from '../services/firebase';
import { getStoredPin } from '../services/organizerStorage';
import type { WalkEvent, Coordinates } from '../types';

interface WalkEventViewProps {
  eventId: string;
  isOrganizerMode?: boolean;
  onClose?: () => void;
}

export const WalkEventView: React.FC<WalkEventViewProps> = ({
  eventId,
  isOrganizerMode = false,
  onClose,
}) => {
  const [event, setEvent] = useState<WalkEvent | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Organizer state
  const [showPinModal, setShowPinModal] = useState(false);
  const [isOrganizerVerified, setIsOrganizerVerified] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const [isEndingEvent, setIsEndingEvent] = useState(false);

  // Route editing state
  const [isEditingRoute, setIsEditingRoute] = useState(false);
  const [editingRoute, setEditingRoute] = useState<Coordinates[]>([]);
  const [isSavingRoute, setIsSavingRoute] = useState(false);
  const editMapRef = useRef<WalkMapComponentRef>(null);

  // Live location subscription
  const { location, lastUpdateAgo, isStale } = useLiveLocation(eventId);

  // Toast notifications
  const { toast, showToast, hideToast } = useToast();

  // Participant's own location (stays on this device, never sent to Firebase)
  const viewMapRef = useRef<WalkMapComponentRef>(null);
  const {
    position: myPosition,
    error: myLocationError,
    isTracking: isShowingMyLocation,
    startTracking: startMyLocation,
    stopTracking: stopMyLocation,
  } = useGeolocation({ maximumAge: 10000 });

  const myLocation = useMemo(() => {
    if (!isShowingMyLocation || !myPosition) return null;
    return {
      lat: myPosition.coords.latitude,
      lng: myPosition.coords.longitude,
      accuracy: myPosition.coords.accuracy,
    };
  }, [isShowingMyLocation, myPosition]);

  const distanceToGuide = useMemo(() => {
    if (!myLocation || !location) return null;
    return haversineDistance(myLocation, location);
  }, [myLocation, location]);

  // Surface location errors (permission denied, timeout, ...) and reset the toggle
  useEffect(() => {
    if (myLocationError) {
      showToast(myLocationError, 'error');
      stopMyLocation();
    }
  }, [myLocationError, showToast, stopMyLocation]);

  const canShowMyLocation = !isOrganizerVerified && event?.status === 'active';

  // Stop tracking if the viewer becomes the organizer or the event ends
  useEffect(() => {
    if (!canShowMyLocation && isShowingMyLocation) {
      stopMyLocation();
    }
  }, [canShowMyLocation, isShowingMyLocation, stopMyLocation]);

  const toggleMyLocation = useCallback(() => {
    if (isShowingMyLocation) {
      stopMyLocation();
    } else {
      startMyLocation();
    }
  }, [isShowingMyLocation, startMyLocation, stopMyLocation]);

  const centerOnMe = useCallback(() => {
    if (myLocation) viewMapRef.current?.centerOnLocation(myLocation.lat, myLocation.lng, 17);
  }, [myLocation]);

  const showMeAndGuide = useCallback(() => {
    const points = [myLocation, location].filter(
      (p): p is NonNullable<typeof p> => !!p
    ).map(p => ({ lat: p.lat, lng: p.lng }));
    viewMapRef.current?.fitToPoints(points);
  }, [myLocation, location]);

  // Fetch event data
  useEffect(() => {
    const fetchEvent = async () => {
      try {
        const eventData = await getWalkEvent(eventId);
        if (eventData) {
          setEvent(eventData);
          // Handle organizer mode
          if (isOrganizerMode) {
            // Check for stored PIN (auto-verify if matches)
            const storedPin = getStoredPin(eventId);
            if (storedPin && storedPin === eventData.organizerPin) {
              setIsOrganizerVerified(true);
            } else {
              setShowPinModal(true);
            }
          }
        } else {
          setError('Event not found');
        }
      } catch (err) {
        setError('Failed to load event');
        console.error('Fetch event error:', err);
      } finally {
        setIsLoading(false);
      }
    };

    fetchEvent();
  }, [eventId, isOrganizerMode]);

  // Handle PIN submission
  const handlePinSubmit = useCallback((enteredPin: string) => {
    if (event && enteredPin === event.organizerPin) {
      setIsOrganizerVerified(true);
      setShowPinModal(false);
      setPinError(null);
    } else {
      setPinError('Incorrect PIN');
    }
  }, [event]);

  // Handle broadcast status change
  const handleBroadcastStatus = useCallback((status: 'broadcasting' | 'stopped' | 'error') => {
    setIsBroadcasting(status === 'broadcasting');
  }, []);

  // Start/stop broadcasting
  const toggleBroadcasting = useCallback(async () => {
    const newState = !isBroadcasting;
    setIsBroadcasting(newState);

    // If stopping, clear the location from Firebase so the flag disappears
    if (!newState && event) {
      try {
        await clearOrganizerLocation(event.id);
      } catch (err) {
        console.error('Failed to clear location:', err);
      }
    }
  }, [isBroadcasting, event]);

  // End event (mark as ended and clear location)
  const handleEndEvent = useCallback(async () => {
    if (!event) return;

    const confirmed = window.confirm(
      'Are you sure you want to end this event? This will stop location sharing and mark the event as ended.'
    );
    if (!confirmed) return;

    setIsEndingEvent(true);
    try {
      // Stop broadcasting first
      setIsBroadcasting(false);
      // Update event status
      await updateWalkEventStatus(event.id, 'ended');
      // Clear the organizer location
      await clearOrganizerLocation(event.id);
      // Update local state
      setEvent({ ...event, status: 'ended' });
    } catch (err) {
      console.error('Failed to end event:', err);
      alert('Failed to end event. Please try again.');
    } finally {
      setIsEndingEvent(false);
    }
  }, [event]);

  // Reactivate event
  const handleReactivateEvent = useCallback(async () => {
    if (!event) return;

    setIsEndingEvent(true);
    try {
      await updateWalkEventStatus(event.id, 'active');
      setEvent({ ...event, status: 'active' });
    } catch (err) {
      console.error('Failed to reactivate event:', err);
      alert('Failed to reactivate event. Please try again.');
    } finally {
      setIsEndingEvent(false);
    }
  }, [event]);

  // Share event link
  const handleShare = useCallback(() => {
    const url = `${window.location.origin}/#/${eventId}`;
    if (navigator.share) {
      navigator.share({
        title: event?.name || 'Walk Event',
        url,
      });
    } else {
      navigator.clipboard.writeText(url);
      showToast('Link copied!', 'success');
    }
  }, [eventId, event?.name, showToast]);

  // Start editing route
  const handleStartEditRoute = useCallback(async () => {
    if (!event) return;

    if (isBroadcasting) {
      const confirmed = window.confirm(
        'Editing the route will pause location broadcasting. Continue?'
      );
      if (!confirmed) return;
      setIsBroadcasting(false);
      await clearOrganizerLocation(event.id);
    }

    setEditingRoute([...event.route]);
    setIsEditingRoute(true);
  }, [event, isBroadcasting]);

  // Cancel editing route
  const handleCancelEditRoute = useCallback(() => {
    setIsEditingRoute(false);
    setEditingRoute([]);
  }, []);

  // Save edited route
  const handleSaveRoute = useCallback(async () => {
    if (!event || editingRoute.length < 2) return;

    const confirmed = window.confirm(
      'Save the updated route? All participants will see the new route.'
    );
    if (!confirmed) return;

    setIsSavingRoute(true);
    try {
      await updateWalkEventRoute(event.id, editingRoute);
      setEvent({ ...event, route: editingRoute });
      setIsEditingRoute(false);
      setEditingRoute([]);
      showToast('Route updated!', 'success');
    } catch (err) {
      console.error('Failed to update route:', err);
      showToast('Failed to update route. Please try again.', 'error');
    } finally {
      setIsSavingRoute(false);
    }
  }, [event, editingRoute, showToast]);

  // Handle route change during editing
  const handleEditRouteChange = useCallback((newRoute: Coordinates[]) => {
    setEditingRoute(newRoute);
  }, []);

  // Undo last point during editing
  const handleEditUndo = useCallback(() => {
    setEditingRoute(prev => prev.slice(0, -1));
  }, []);

  // Clear all points during editing
  const handleEditClear = useCallback(() => {
    setEditingRoute([]);
  }, []);

  // Handle place selection during route editing
  const handleEditPlaceSelected = useCallback((location: { lat: number; lng: number }) => {
    editMapRef.current?.centerOnLocation(location.lat, location.lng, 16);
  }, []);

  if (isLoading) {
    return (
      <div className="h-screen flex items-center justify-center bg-gray-100 dark:bg-gray-950">
        <div className="text-center">
          <div className="animate-spin w-12 h-12 border-4 border-green-600 border-t-transparent rounded-full mx-auto mb-4"></div>
          <p className="text-gray-600 dark:text-gray-400">Loading event...</p>
        </div>
      </div>
    );
  }

  if (error || !event) {
    return (
      <div className="h-screen flex items-center justify-center bg-gray-100 dark:bg-gray-950 p-4">
        <div className="bg-white dark:bg-gray-900 rounded-xl shadow-lg p-8 text-center max-w-md">
          <div className="text-5xl mb-4">😕</div>
          <h2 className="text-xl font-bold text-gray-800 dark:text-gray-100 mb-2">
            {error || 'Event not found'}
          </h2>
          <p className="text-gray-600 dark:text-gray-400 mb-6">
            This event may have been deleted or the link is incorrect.
          </p>
          <button
            onClick={() => window.location.hash = '/create'}
            className="px-6 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700"
          >
            Create New Event
          </button>
          {onClose && (
            <button
              onClick={onClose}
              className="block w-full mt-3 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
            >
              Go Back
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen bg-gray-100 dark:bg-gray-950 flex flex-col overflow-hidden">
      {/* Header */}
      <header className="flex-shrink-0 bg-white dark:bg-gray-900 shadow-sm">
        <div className="px-4 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              {onClose && (
                <button
                  onClick={onClose}
                  className="text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 text-2xl"
                >
                  ←
                </button>
              )}
              <div>
                <h1 className="text-xl font-bold text-gray-800 dark:text-gray-100">{event.name}</h1>
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  {event.route.length} points • {event.broadcastMode === 'continuous' ? 'Continuous' : 'On-demand'} updates
                </p>
              </div>
            </div>
            {isOrganizerVerified && (
              <div className="flex items-center gap-2">
                {isBroadcasting ? (
                  <>
                    <span className="w-4 h-4 rounded-full bg-green-500 animate-pulse flex items-center justify-center text-white text-[10px]">📡</span>
                    <span className="text-sm text-green-600 dark:text-green-400 font-medium">
                      Broadcasting
                    </span>
                  </>
                ) : (
                  <>
                    <span className="w-4 h-4 rounded-full bg-gray-300 dark:bg-gray-600 flex items-center justify-center text-[10px]">⏸</span>
                    <span className="text-sm text-gray-500 dark:text-gray-400">
                      Paused
                    </span>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Main Content */}
      {isEditingRoute ? (
        <main className="flex-1 flex flex-col overflow-hidden">
          {/* Edit Route Header Bar */}
          <div className="flex-shrink-0 bg-amber-50 dark:bg-amber-900/20 border-b border-amber-200 dark:border-amber-800 px-4 py-3">
            <div className="flex items-center justify-between">
              <h2 className="font-medium text-amber-800 dark:text-amber-200">Editing Route</h2>
              <div className="flex gap-2">
                <button
                  onClick={handleCancelEditRoute}
                  disabled={isSavingRoute}
                  className="px-4 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  onClick={handleSaveRoute}
                  disabled={isSavingRoute || editingRoute.length < 2}
                  className="px-4 py-2 text-sm bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:bg-gray-300 disabled:cursor-not-allowed"
                >
                  {isSavingRoute ? 'Saving...' : 'Save Route'}
                </button>
              </div>
            </div>
          </div>

          {/* Map with drawing mode */}
          <div className="flex-1 flex flex-col">
            <div className="p-3 border-b dark:border-gray-700 bg-white dark:bg-gray-900">
              <PlaceSearchBar onPlaceSelected={handleEditPlaceSelected} />
            </div>
            <div className="flex-1">
              <WalkMapComponent
                ref={editMapRef}
                route={editingRoute}
                isDrawingMode={true}
                onRouteChange={handleEditRouteChange}
              />
            </div>
            <div className="flex-shrink-0 p-3 bg-gray-50 dark:bg-gray-800 border-t dark:border-gray-700 flex justify-between items-center">
              <span className="text-sm text-gray-600 dark:text-gray-400">
                {editingRoute.length} points • Click map to add points
              </span>
              <div className="flex gap-2">
                <button
                  onClick={handleEditUndo}
                  disabled={editingRoute.length === 0}
                  className="px-3 py-1 text-sm bg-gray-200 dark:bg-gray-700 rounded hover:bg-gray-300 dark:hover:bg-gray-600 disabled:opacity-50 text-gray-700 dark:text-gray-300"
                >
                  Undo
                </button>
                <button
                  onClick={handleEditClear}
                  disabled={editingRoute.length === 0}
                  className="px-3 py-1 text-sm bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400 rounded hover:bg-red-200 dark:hover:bg-red-900/50 disabled:opacity-50"
                >
                  Clear
                </button>
              </div>
            </div>
          </div>
        </main>
      ) : (
      <main className="flex-1 flex flex-col md:flex-row overflow-hidden">
        {/* Map - larger height on mobile, flex-1 on desktop */}
        <div className="relative h-[65vh] md:h-auto md:flex-1">
          <WalkMapComponent
            ref={viewMapRef}
            route={event.route}
            organizerLocation={location}
            userLocation={canShowMyLocation ? myLocation : null}
            showCenterButton={isOrganizerVerified}
          />

          {/* Participant location controls */}
          {canShowMyLocation && (
            <div className="absolute bottom-6 left-3 z-10 flex flex-col gap-2">
              {myLocation && (
                <>
                  <button
                    onClick={centerOnMe}
                    className="px-3 py-2 bg-white text-gray-700 text-sm font-medium rounded-lg shadow-lg hover:bg-gray-50 transition-colors flex items-center gap-2 border"
                  >
                    <span className="w-3 h-3 rounded-full bg-blue-600 border-2 border-white shadow" /> Center on me
                  </button>
                  {location && (
                    <button
                      onClick={showMeAndGuide}
                      className="px-3 py-2 bg-white text-gray-700 text-sm font-medium rounded-lg shadow-lg hover:bg-gray-50 transition-colors flex items-center gap-2 border"
                    >
                      <span>🗺️</span> Me + guide
                    </button>
                  )}
                </>
              )}
              <button
                onClick={toggleMyLocation}
                aria-pressed={isShowingMyLocation}
                className={`px-3 py-2 text-sm font-medium rounded-lg shadow-lg transition-colors flex items-center gap-2 ${
                  isShowingMyLocation
                    ? 'bg-blue-600 text-white hover:bg-blue-700'
                    : 'bg-green-600 text-white hover:bg-green-700'
                }`}
              >
                <span>📍</span>
                {isShowingMyLocation
                  ? (myLocation ? 'Hide my location' : 'Locating you…')
                  : 'Show my location'}
              </button>
            </div>
          )}
        </div>

        {/* Sidebar - scrollable on mobile */}
        <div className="flex-1 md:flex-none w-full md:w-80 bg-white dark:bg-gray-900 shadow-lg p-4 space-y-4 overflow-y-auto">
          {/* Location Status */}
          <div className="bg-gray-50 dark:bg-gray-800 rounded-lg p-4">
            <h3 className="font-medium text-gray-800 dark:text-gray-200 mb-2">Organizer Location</h3>
            {location ? (
              <div>
                <div className="flex items-center gap-2 mb-2">
                  {isStale ? (
                    <>
                      <span className="w-5 h-5 rounded-full bg-amber-500 flex items-center justify-center text-white text-xs">⏱</span>
                      <span className="text-sm text-amber-700 dark:text-amber-400 font-medium">
                        Stale
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="w-5 h-5 rounded-full bg-green-500 flex items-center justify-center text-white text-xs">✓</span>
                      <span className="text-sm text-green-700 dark:text-green-400 font-medium">
                        Active
                      </span>
                    </>
                  )}
                </div>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Updated {lastUpdateAgo}s ago
                </p>
              </div>
            ) : (
              <div>
                <div className="flex items-center gap-2 mb-3">
                  <span className="w-5 h-5 rounded-full bg-gray-400 flex items-center justify-center text-white text-xs animate-pulse">○</span>
                  <span className="text-sm text-gray-600 dark:text-gray-400">
                    Waiting for organizer
                    <span className="inline-flex ml-1">
                      <span className="animate-bounce" style={{ animationDelay: '0ms' }}>.</span>
                      <span className="animate-bounce" style={{ animationDelay: '150ms' }}>.</span>
                      <span className="animate-bounce" style={{ animationDelay: '300ms' }}>.</span>
                    </span>
                  </span>
                </div>
                <p className="text-xs text-gray-500 dark:text-gray-400 bg-gray-100 dark:bg-gray-700/50 p-2 rounded">
                  The organizer will start sharing their location soon. You'll see their position on the map as an orange flag.
                </p>
              </div>
            )}
          </div>

          {/* Distance to guide (participants only) */}
          {canShowMyLocation && (
            <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-100 dark:border-blue-900/40 rounded-lg p-4">
              <h3 className="font-medium text-gray-800 dark:text-gray-200 mb-2">Distance to Guide</h3>
              {!isShowingMyLocation ? (
                <div>
                  <p className="text-sm text-gray-600 dark:text-gray-400 mb-3">
                    Turn on your location to see where you are and how far you are from the guide.
                  </p>
                  <button
                    onClick={toggleMyLocation}
                    className="w-full py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium transition-colors"
                  >
                    📍 Show my location
                  </button>
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
                    Your location stays on your device and is never shared.
                  </p>
                </div>
              ) : !myLocation ? (
                <p className="text-sm text-gray-600 dark:text-gray-400">Finding your location…</p>
              ) : distanceToGuide === null ? (
                <p className="text-sm text-gray-600 dark:text-gray-400">
                  You're on the map (blue dot). Distance will appear once the guide starts sharing.
                </p>
              ) : (
                <div>
                  <p className="text-3xl font-bold text-blue-700 dark:text-blue-300">
                    {formatDistance(distanceToGuide)}
                    <span className="text-base font-medium text-gray-600 dark:text-gray-400"> away</span>
                  </p>
                  <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                    About {estimateWalkMinutes(distanceToGuide)} min walk · straight-line
                  </p>
                  {isStale && (
                    <p className="text-xs text-amber-700 dark:text-amber-400 mt-1">
                      ⏱ Based on the guide's last known position
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Organizer Controls */}
          {isOrganizerVerified && (
            <div className="space-y-4">
              <div className="border-t dark:border-gray-700 pt-4">
                <h3 className="font-medium text-gray-800 dark:text-gray-200 mb-3">Organizer Controls</h3>

                {/* Event Status Banner */}
                {event.status === 'ended' && (
                  <div className="bg-gray-100 dark:bg-gray-800 rounded-lg p-3 mb-3 text-center">
                    <p className="text-gray-600 dark:text-gray-400 text-sm">
                      This event has ended
                    </p>
                  </div>
                )}

                {/* Broadcasting controls (only for active events) */}
                {event.status === 'active' && (
                  <button
                    onClick={toggleBroadcasting}
                    className={`w-full py-3 rounded-lg font-medium transition-colors ${
                      isBroadcasting
                        ? 'bg-red-600 hover:bg-red-700 text-white'
                        : 'bg-green-600 hover:bg-green-700 text-white'
                    }`}
                  >
                    {isBroadcasting ? '⏹️ Stop Broadcasting' : '▶️ Start Broadcasting'}
                  </button>
                )}

                {/* End/Reactivate Event Button */}
                <button
                  onClick={event.status === 'active' ? handleEndEvent : handleReactivateEvent}
                  disabled={isEndingEvent}
                  className={`w-full py-3 mt-3 rounded-lg font-medium transition-colors ${
                    event.status === 'active'
                      ? 'bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-300 dark:hover:bg-gray-600'
                      : 'bg-green-600 hover:bg-green-700 text-white'
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  {isEndingEvent
                    ? 'Processing...'
                    : event.status === 'active'
                      ? '🏁 End Event'
                      : '🔄 Reactivate Event'
                  }
                </button>

                {/* Edit Route Button */}
                <button
                  onClick={handleStartEditRoute}
                  className="w-full py-3 mt-3 rounded-lg font-medium transition-colors border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"
                >
                  ✏️ Edit Route
                </button>
              </div>

              {isBroadcasting && event.status === 'active' && (
                <LocationBroadcaster
                  event={event}
                  isActive={isBroadcasting}
                  onStatusChange={handleBroadcastStatus}
                />
              )}
            </div>
          )}

          {/* Event Status Notice */}
          {!isOrganizerVerified && event.status === 'ended' && (
            <div className="bg-gray-100 dark:bg-gray-800 rounded-lg p-4 text-center">
              <div className="text-2xl mb-2">🏁</div>
              <p className="text-sm font-medium text-gray-700 dark:text-gray-300">This event has ended</p>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                The route is still visible on the map for reference.
              </p>
            </div>
          )}

          {/* Share Button */}
          <button
            onClick={handleShare}
            className="w-full py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800"
          >
            Share Event Link
          </button>
        </div>
      </main>
      )}

      {/* PIN Modal */}
      <OrganizerPinModal
        isOpen={showPinModal}
        onClose={() => {
          setShowPinModal(false);
          // Navigate to participant view if cancelled
          window.location.hash = `/${eventId}`;
        }}
        onSubmit={handlePinSubmit}
        error={pinError || undefined}
      />

      {/* Toast notifications */}
      <Toast
        message={toast.message}
        isVisible={toast.isVisible}
        onClose={hideToast}
        type={toast.type}
      />
    </div>
  );
};

export default WalkEventView;
