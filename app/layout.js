import './globals.css';

export const metadata = {
  title: 'InstaDownload — Download Instagram Photos & Videos',
  description:
    'Paste a public Instagram post, Reel, or video link and download the original media.',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-white text-black antialiased">{children}</body>
    </html>
  );
}
