// A live selfie from the front camera. There is no "choose a photo" option on purpose: the check is that the
// person is here now. The picture goes to the bank's verification provider and is not kept by this app.
import { useEffect, useRef, useState } from 'react';
import { ApiError } from './api';
import { Notice } from './ui';

export function Selfie({ onPicture, what }: { onPicture: (image: string) => Promise<unknown>; what: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const [state, setState] = useState<'off' | 'starting' | 'on' | 'checking'>('off');
  const [error, setError] = useState<string | null>(null);
  const stop = () => {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  };
  useEffect(() => stop, []);

  async function start() {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      return setError('This browser cannot open the camera here. Use a phone or computer with a camera, over a secure (https) address.');
    }
    setState('starting');
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 960 }, height: { ideal: 960 } }, audio: false });
      if (!video.current) return stop();
      video.current.srcObject = stream.current;
      await video.current.play();
      setState('on');
    } catch (e) {
      stop();
      setState('off');
      const name = (e as DOMException)?.name;
      setError(name === 'NotAllowedError' ? 'Allow the camera for this site in your browser settings, then try again.' : name === 'NotFoundError' ? 'We could not find a camera on this device.' : 'The camera did not start. Close other apps that use it and try again.');
    }
  }

  async function take() {
    const v = video.current;
    if (!v?.videoWidth) return;
    const side = Math.min(v.videoWidth, v.videoHeight);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = Math.min(side, 800);
    canvas.getContext('2d')!.drawImage(v, (v.videoWidth - side) / 2, (v.videoHeight - side) / 2, side, side, 0, 0, canvas.width, canvas.height);
    const image = canvas.toDataURL('image/jpeg', 0.9);
    stop();
    setState('checking');
    setError(null);
    try {
      await onPicture(image);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Something went wrong. Please try again.');
      setState('off');
    }
  }

  return (
    <div className="selfie">
      <div className={`selfie-frame ${state === 'on' ? 'is-on' : ''}`}>
        <video ref={video} muted playsInline aria-label="Your camera" />
        {state !== 'on' && <span className="selfie-hint">{state === 'checking' ? 'Checking…' : state === 'starting' ? 'Opening the camera…' : 'Your face goes here'}</span>}
      </div>
      <p className="muted small">Face a light, take off glasses or a cap, and look straight at the camera. We compare it with the photo on your BVN or NIN {what}.</p>
      {error && <Notice tone="error">{error}</Notice>}
      {state === 'on' ? (
        <button type="button" className="button button-block" onClick={take}>
          Take selfie
        </button>
      ) : (
        <button type="button" className="button button-block" onClick={start} disabled={state !== 'off'}>
          {error ? 'Try again' : 'Open camera'}
        </button>
      )}
    </div>
  );
}
