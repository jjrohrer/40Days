<?php

use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(web: __DIR__.'/../routes/web.php')
    ->withMiddleware(function (Middleware $middleware): void {
        require_once __DIR__.'/../LoadReport.php';
        $middleware->prepend(LoadReport\LoadReport::class);
    })
    ->withExceptions(function (Exceptions $exceptions): void {
        //
    })->create();
