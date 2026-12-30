<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="csrf-token" content="{{ csrf_token() }}">
    <title>40-Day Smite</title>
    <link rel="stylesheet" href="/report.css?v={{ filemtime(public_path('report.css')) }}">
</head>
<body>
<main class="wrap">
    <header class="top"><h1>40-Day Smite: report card</h1><a href="/tests">Individual tests</a></header>
    <div id="app">Loading…</div>
</main>
<script src="/report.js?v={{ filemtime(public_path('report.js')) }}"></script>
</body>
</html>
