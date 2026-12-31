mock_provider "aws" {
  mock_data "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/example"
    }
  }

  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      arn = "arn:aws:cloudfront::123456789012:distribution/EXAMPLE"
    }
  }
}

override_resource {
  target = aws_s3_bucket.site
  values = {
    arn                         = "arn:aws:s3:::kanjisurasura-site"
    bucket_regional_domain_name = "kanjisurasura-site.s3.ap-northeast-1.amazonaws.com"
  }
}

override_resource {
  target = aws_s3_bucket.dev
  values = {
    arn                         = "arn:aws:s3:::kanjisurasura-site-dev"
    bucket_regional_domain_name = "kanjisurasura-site-dev.s3.ap-northeast-1.amazonaws.com"
  }
}

override_resource {
  target = aws_cloudfront_distribution.site
  values = {
    arn            = "arn:aws:cloudfront::123456789012:distribution/EXAMPLEPROD"
    id             = "EXAMPLEPROD"
    domain_name    = "prod-example.cloudfront.net"
    hosted_zone_id = "Z2FDTNDATAQYW2"
  }
}

override_resource {
  target = aws_cloudfront_distribution.dev
  values = {
    arn            = "arn:aws:cloudfront::123456789012:distribution/EXAMPLEDEV"
    id             = "EXAMPLEDEV"
    domain_name    = "dev-example.cloudfront.net"
    hosted_zone_id = "Z2FDTNDATAQYW2"
  }
}

override_resource {
  target = aws_acm_certificate.dev
  values = {
    arn = "arn:aws:acm:us-east-1:123456789012:certificate/dev-example"
    domain_validation_options = [{
      domain_name           = "dev.kanjisurasura.com"
      resource_record_name  = "_example.dev.kanjisurasura.com."
      resource_record_type  = "CNAME"
      resource_record_value = "_example.acm-validations.aws."
    }]
  }
}

override_resource {
  target = aws_cloudfront_origin_access_control.site
  values = {
    id = "EXAMPLEPRODOAC"
  }
}

override_resource {
  target = aws_cloudfront_origin_access_control.dev
  values = {
    id = "EXAMPLEDEVOAC"
  }
}

override_resource {
  target = aws_route53_record.dev_validation
  values = {
    fqdn = "_example.dev.kanjisurasura.com"
  }
}

run "site_is_private_and_served_over_https" {
  assert {
    condition = alltrue([
      aws_s3_bucket_public_access_block.site.block_public_acls,
      aws_s3_bucket_public_access_block.site.block_public_policy,
      aws_s3_bucket_public_access_block.site.ignore_public_acls,
      aws_s3_bucket_public_access_block.site.restrict_public_buckets,
    ])
    error_message = "The site bucket must block all public access."
  }

  assert {
    condition = alltrue([
      length(jsondecode(aws_s3_bucket_policy.site.policy).Statement) == 1,
      jsonencode(jsondecode(aws_s3_bucket_policy.site.policy).Statement[0].Principal) == jsonencode({ Service = "cloudfront.amazonaws.com" }),
      jsonencode(jsondecode(aws_s3_bucket_policy.site.policy).Statement[0].Action) == jsonencode("s3:GetObject"),
      jsondecode(aws_s3_bucket_policy.site.policy).Statement[0].Condition.StringEquals["AWS:SourceArn"] == aws_cloudfront_distribution.site.arn,
    ])
    error_message = "Only this CloudFront distribution may read the site bucket."
  }

  assert {
    condition     = one(aws_cloudfront_distribution.site.origin).origin_access_control_id == aws_cloudfront_origin_access_control.site.id
    error_message = "CloudFront must reach the bucket through Origin Access Control."
  }

  assert {
    condition     = aws_cloudfront_distribution.site.price_class == "PriceClass_200"
    error_message = "The distribution must use PriceClass_200."
  }

  assert {
    condition     = aws_cloudfront_distribution.site.default_cache_behavior[0].viewer_protocol_policy == "redirect-to-https"
    error_message = "HTTP requests must be redirected to HTTPS."
  }

  assert {
    condition     = aws_route53_record.site.name == "kanjisurasura.com" && one(aws_route53_record.site.alias).name == aws_cloudfront_distribution.site.domain_name
    error_message = "kanjisurasura.com must point at the distribution."
  }
}

run "dev_site_is_private_and_isolated_from_prod" {
  assert {
    condition = (
      aws_s3_bucket.dev.arn != aws_s3_bucket.site.arn &&
      aws_cloudfront_distribution.dev.arn != aws_cloudfront_distribution.site.arn &&
      aws_acm_certificate.dev.arn != data.aws_acm_certificate.site.arn
    )
    error_message = "The dev and prod test fixtures must be distinct."
  }

  assert {
    condition = aws_s3_bucket.dev.bucket == "kanjisurasura-site-dev" && alltrue([
      aws_s3_bucket_public_access_block.dev.bucket == aws_s3_bucket.dev.id,
      aws_s3_bucket_public_access_block.dev.block_public_acls,
      aws_s3_bucket_public_access_block.dev.block_public_policy,
      aws_s3_bucket_public_access_block.dev.ignore_public_acls,
      aws_s3_bucket_public_access_block.dev.restrict_public_buckets,
    ])
    error_message = "The dev site bucket must block all public access."
  }

  assert {
    condition = aws_s3_bucket_policy.dev.bucket == aws_s3_bucket.dev.id && jsondecode(aws_s3_bucket_policy.dev.policy) == {
      Version = "2012-10-17"
      Statement = [{
        Sid       = "AllowCloudFrontRead"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.dev.arn}/*"
        Condition = {
          StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.dev.arn }
        }
      }]
    }
    error_message = "Only the dev distribution may read the dev bucket."
  }

  assert {
    condition = aws_s3_bucket_policy.site.bucket == aws_s3_bucket.site.id && jsondecode(aws_s3_bucket_policy.site.policy) == {
      Version = "2012-10-17"
      Statement = [{
        Sid       = "AllowCloudFrontRead"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.site.arn}/*"
        Condition = {
          StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.site.arn }
        }
      }]
    }
    error_message = "Only the prod distribution may read the prod bucket."
  }

  assert {
    condition = (
      aws_cloudfront_origin_access_control.dev.name == "kanjisurasura-site-dev" &&
      aws_cloudfront_origin_access_control.dev.origin_access_control_origin_type == "s3" &&
      aws_cloudfront_origin_access_control.dev.signing_behavior == "always" &&
      aws_cloudfront_origin_access_control.dev.signing_protocol == "sigv4"
    )
    error_message = "The dev Origin Access Control must always sign S3 requests with SigV4."
  }

  assert {
    condition = (
      one(aws_cloudfront_distribution.dev.origin).origin_id == "dev-site-bucket" &&
      one(aws_cloudfront_distribution.dev.origin).domain_name == aws_s3_bucket.dev.bucket_regional_domain_name &&
      one(aws_cloudfront_distribution.dev.origin).origin_access_control_id == aws_cloudfront_origin_access_control.dev.id
    )
    error_message = "The dev distribution must reach the dev bucket through the dev Origin Access Control."
  }

  assert {
    condition = (
      aws_cloudfront_distribution.dev.enabled &&
      toset(aws_cloudfront_distribution.dev.aliases) == toset(["dev.kanjisurasura.com"]) &&
      aws_cloudfront_distribution.dev.default_root_object == "index.html" &&
      aws_cloudfront_distribution.dev.price_class == "PriceClass_200" &&
      aws_cloudfront_distribution.dev.restrictions[0].geo_restriction[0].restriction_type == "none"
    )
    error_message = "The dev distribution must serve dev.kanjisurasura.com with the same reach as prod."
  }

  assert {
    condition = (
      aws_cloudfront_distribution.dev.default_cache_behavior[0].target_origin_id == "dev-site-bucket" &&
      aws_cloudfront_distribution.dev.default_cache_behavior[0].viewer_protocol_policy == "redirect-to-https" &&
      toset(aws_cloudfront_distribution.dev.default_cache_behavior[0].allowed_methods) == toset(["GET", "HEAD"]) &&
      toset(aws_cloudfront_distribution.dev.default_cache_behavior[0].cached_methods) == toset(["GET", "HEAD"]) &&
      aws_cloudfront_distribution.dev.default_cache_behavior[0].cache_policy_id == data.aws_cloudfront_cache_policy.caching_optimized.id &&
      aws_cloudfront_distribution.dev.default_cache_behavior[0].compress
    )
    error_message = "The dev distribution must redirect to HTTPS and use the optimized cache policy."
  }

  assert {
    condition = (
      aws_acm_certificate.dev.region == "us-east-1" &&
      aws_acm_certificate.dev.domain_name == "dev.kanjisurasura.com" &&
      aws_acm_certificate.dev.validation_method == "DNS"
    )
    error_message = "The dev certificate must be DNS validated in us-east-1."
  }

  assert {
    condition = (
      aws_route53_record.dev_validation.zone_id == data.aws_route53_zone.site.zone_id &&
      aws_route53_record.dev_validation.name == one(aws_acm_certificate.dev.domain_validation_options).resource_record_name &&
      aws_route53_record.dev_validation.type == one(aws_acm_certificate.dev.domain_validation_options).resource_record_type &&
      toset(aws_route53_record.dev_validation.records) == toset([one(aws_acm_certificate.dev.domain_validation_options).resource_record_value]) &&
      aws_route53_record.dev_validation.ttl == 60
    )
    error_message = "The validation record must come from the dev certificate's validation options."
  }

  assert {
    condition = (
      aws_acm_certificate_validation.dev.region == "us-east-1" &&
      aws_acm_certificate_validation.dev.certificate_arn == aws_acm_certificate.dev.arn &&
      toset(aws_acm_certificate_validation.dev.validation_record_fqdns) == toset([aws_route53_record.dev_validation.fqdn])
    )
    error_message = "The dev certificate must be validated with the dev validation record."
  }

  assert {
    condition = (
      aws_cloudfront_distribution.dev.viewer_certificate[0].acm_certificate_arn == aws_acm_certificate.dev.arn &&
      aws_cloudfront_distribution.dev.viewer_certificate[0].ssl_support_method == "sni-only" &&
      aws_cloudfront_distribution.dev.viewer_certificate[0].minimum_protocol_version == "TLSv1.2_2021" &&
      aws_cloudfront_distribution.site.viewer_certificate[0].acm_certificate_arn == data.aws_acm_certificate.site.arn
    )
    error_message = "Each distribution must use its own certificate."
  }

  assert {
    condition = (
      aws_route53_record.dev.zone_id == data.aws_route53_zone.site.zone_id &&
      aws_route53_record.dev.name == "dev.kanjisurasura.com" &&
      aws_route53_record.dev.type == "A" &&
      one(aws_route53_record.dev.alias).name == aws_cloudfront_distribution.dev.domain_name &&
      one(aws_route53_record.dev.alias).zone_id == aws_cloudfront_distribution.dev.hosted_zone_id &&
      !one(aws_route53_record.dev.alias).evaluate_target_health
    )
    error_message = "dev.kanjisurasura.com must point at the dev distribution."
  }

  assert {
    condition = (
      aws_route53_record.site.zone_id == data.aws_route53_zone.site.zone_id &&
      one(aws_route53_record.site.alias).name == aws_cloudfront_distribution.site.domain_name &&
      one(aws_route53_record.site.alias).zone_id == aws_cloudfront_distribution.site.hosted_zone_id
    )
    error_message = "kanjisurasura.com must point at the prod distribution."
  }

  assert {
    condition = (
      output.dev_site_bucket == aws_s3_bucket.dev.bucket &&
      output.dev_cloudfront_distribution_id == aws_cloudfront_distribution.dev.id &&
      output.dev_site_url == "https://dev.kanjisurasura.com"
    )
    error_message = "The dev outputs must describe the dev site."
  }
}
